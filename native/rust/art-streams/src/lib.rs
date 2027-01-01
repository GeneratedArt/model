#![forbid(unsafe_code)]
use std::collections::BTreeMap;

const MAX_TIME: u64 = 10_000_000_000_000;
pub const MAX_PENDING: usize = 4096;
const MAX_SOURCES: usize = 32;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    InvalidClock,
    InvalidSource,
    InvalidSample,
    InvalidBudget,
    InvalidReset,
    Cancelled,
    MarkerMissing,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Value {
    Measured(i32),
    Missing,
    Reset,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Event {
    pub source: u8,
    pub sequence: u64,
    pub epoch: u32,
    pub event_us: u64,
    pub arrival_us: u64,
    pub uncertainty_us: u32,
    pub value: Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Enqueue {
    Accepted,
    OldOrDuplicate,
    TooLate,
    Shed,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Losses {
    pub duplicate_or_stale: u64,
    pub late: u64,
    pub shed: u64,
    pub cancelled: usize,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct Source {
    last_sequence: Option<u64>,
    epoch: u32,
    epoch_start: u64,
    latest_event: u64,
}

#[derive(Clone, Debug)]
pub struct Replay {
    pending: BTreeMap<(u64, u8, u32, u64), Event>,
    sources: [Source; MAX_SOURCES],
    cap: usize,
    allowed_lateness_us: u64,
    sealed_through: Option<u64>,
    last_arrival: u64,
    stopped: bool,
    pub losses: Losses,
}

impl Replay {
    pub fn new(cap: usize, allowed_lateness_us: u64) -> Result<Self, Refusal> {
        if cap == 0 || cap > MAX_PENDING || allowed_lateness_us > 60_000_000 {
            return Err(Refusal::InvalidBudget);
        }
        Ok(Self {
            pending: BTreeMap::new(),
            sources: [Source::default(); MAX_SOURCES],
            cap,
            allowed_lateness_us,
            sealed_through: None,
            last_arrival: 0,
            stopped: false,
            losses: Losses::default(),
        })
    }

    pub fn push(&mut self, event: Event) -> Result<Enqueue, Refusal> {
        if self.stopped {
            return Err(Refusal::Cancelled);
        }
        if event.arrival_us < self.last_arrival
            || event.arrival_us > MAX_TIME
            || event.event_us > MAX_TIME
            || u64::from(event.uncertainty_us) > 60_000_000
        {
            return Err(Refusal::InvalidClock);
        }
        let source = self
            .sources
            .get_mut(usize::from(event.source))
            .ok_or(Refusal::InvalidSource)?;
        if event.epoch < source.epoch
            || event.epoch == source.epoch
                && source
                    .last_sequence
                    .is_some_and(|last| event.sequence <= last)
        {
            self.last_arrival = event.arrival_us;
            self.losses.duplicate_or_stale += 1;
            return Ok(Enqueue::OldOrDuplicate);
        }
        let reset = event.value == Value::Reset;
        if reset != (event.epoch != source.epoch)
            || reset
                && (source.epoch.checked_add(1) != Some(event.epoch)
                    || event.sequence != 0
                    || event.event_us <= source.latest_event)
            || !reset && event.event_us < source.epoch_start
        {
            return Err(Refusal::InvalidReset);
        }
        self.last_arrival = event.arrival_us;
        if self
            .sealed_through
            .is_some_and(|last| event.event_us <= last)
            || event.arrival_us.saturating_sub(event.event_us) > self.allowed_lateness_us
        {
            self.losses.late += 1;
            return Ok(Enqueue::TooLate);
        }
        if self.pending.len() == self.cap {
            self.losses.shed += 1;
            return Ok(Enqueue::Shed);
        }
        source.last_sequence = Some(event.sequence);
        source.epoch = event.epoch;
        source.latest_event = source.latest_event.max(event.event_us);
        if reset {
            source.epoch_start = event.event_us;
        }
        self.pending.insert(
            (event.event_us, event.source, event.epoch, event.sequence),
            event,
        );
        Ok(Enqueue::Accepted)
    }

    /// The caller seals a canonical event-time range. Arrivals for that range then count as late.
    pub fn drain_through(&mut self, watermark_us: u64) -> Result<Vec<Event>, Refusal> {
        if self.stopped {
            return Err(Refusal::Cancelled);
        }
        if watermark_us > MAX_TIME || self.sealed_through.is_some_and(|last| watermark_us < last) {
            return Err(Refusal::InvalidClock);
        }
        self.sealed_through = Some(watermark_us);
        let mut events = Vec::new();
        while let Some((&(time, _, _, _), _)) = self.pending.first_key_value() {
            if time > watermark_us {
                break;
            }
            if let Some((_, event)) = self.pending.pop_first() {
                events.push(event);
            }
        }
        Ok(events)
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    pub fn cancel(&mut self) {
        self.losses.cancelled += self.pending.len();
        self.pending.clear();
        self.stopped = true;
    }
}

#[derive(Clone, Copy)]
pub struct Marker {
    pub local_us: u64,
    pub reference_us: u64,
    pub error_us: u32,
}

/// Affine alignment only between bracketing sync markers.
pub fn align(
    markers: [Marker; 2],
    local_us: u64,
    source_error_us: u32,
) -> Result<(u64, u64), Refusal> {
    let [a, b] = markers;
    if b.local_us <= a.local_us
        || b.reference_us <= a.reference_us
        || b.local_us > MAX_TIME
        || b.reference_us > MAX_TIME
    {
        return Err(Refusal::InvalidClock);
    }
    if !(a.local_us..=b.local_us).contains(&local_us) {
        return Err(Refusal::MarkerMissing);
    }
    let elapsed = u128::from(local_us - a.local_us);
    let source_span = u128::from(b.local_us - a.local_us);
    let reference_span = u128::from(b.reference_us - a.reference_us);
    let mapped = u64::try_from((elapsed * reference_span + source_span / 2) / source_span)
        .map_err(|_| Refusal::InvalidClock)?;
    let source_error =
        u64::try_from((u128::from(source_error_us) * reference_span).div_ceil(source_span))
            .map_err(|_| Refusal::InvalidClock)?;
    Ok((
        a.reference_us + mapped,
        source_error + u64::from(a.error_us.max(b.error_us)) + 1,
    ))
}

/// Centered windowed-sinc decimation. Gaps and unsupported edges stay absent.
pub fn downsample(
    samples: &[Option<f64>],
    factor: usize,
) -> Result<Vec<(usize, Option<f64>)>, Refusal> {
    if samples.len() > 262_144 || !(2..=32).contains(&factor) {
        return Err(Refusal::InvalidBudget);
    }
    if samples
        .iter()
        .flatten()
        .any(|v| !v.is_finite() || v.abs() > 1e9)
    {
        return Err(Refusal::InvalidSample);
    }
    let radius = factor * 8;
    let cutoff = 0.4 / factor as f64;
    let pi = std::f64::consts::PI;
    let taps: Vec<_> = (0..=2 * radius)
        .map(|i| {
            let t = i as f64 - radius as f64;
            let response = if i == radius {
                2.0 * cutoff
            } else {
                (2.0 * pi * cutoff * t).sin() / (pi * t)
            };
            response * (0.5 + 0.5 * (pi * t / radius as f64).cos())
        })
        .collect();
    let dc = taps.iter().sum::<f64>();
    Ok((0..samples.len())
        .step_by(factor)
        .map(|i| {
            let v = i
                .checked_sub(radius)
                .and_then(|start| samples.get(start..=i + radius))
                .and_then(|window| {
                    window
                        .iter()
                        .zip(&taps)
                        .try_fold(0.0, |sum, (value, tap)| value.map(|v| sum + v * tap))
                })
                .map(|v| v / dc);
            (i, v)
        })
        .collect())
}

pub fn frame_at_us(frame: u32, numerator: u32, denominator: u32) -> Result<u64, Refusal> {
    if numerator == 0 || denominator == 0 {
        return Err(Refusal::InvalidClock);
    }
    let us = u128::from(frame) * u128::from(denominator) * 1_000_000 / u128::from(numerator);
    u64::try_from(us)
        .ok()
        .filter(|v| *v <= MAX_TIME)
        .ok_or(Refusal::InvalidClock)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn event(source: u8, sequence: u64, event_us: u64, arrival_us: u64) -> Event {
        Event {
            source,
            sequence,
            epoch: 0,
            event_us,
            arrival_us,
            uncertainty_us: 25,
            value: Value::Measured(5),
        }
    }

    #[test]
    fn reorder_loss_bounded_checkpoint_and_cancel() {
        let mut replay = Replay::new(2, 20).unwrap();
        assert_eq!(replay.push(event(0, 0, 10, 10)), Ok(Enqueue::Accepted));
        assert_eq!(replay.push(event(1, 0, 8, 11)), Ok(Enqueue::Accepted));
        assert_eq!(replay.push(event(1, 0, 8, 12)), Ok(Enqueue::OldOrDuplicate));
        assert_eq!(replay.push(event(1, 1, 12, 12)), Ok(Enqueue::Shed));
        let mut checkpoint = replay.clone();
        let data = replay.drain_through(10).unwrap();
        assert_eq!(data.iter().map(|e| e.event_us).collect::<Vec<_>>(), [8, 10]);
        assert_eq!(checkpoint.drain_through(10), Ok(data));
        assert_eq!(replay.push(event(1, 1, 9, 15)), Ok(Enqueue::TooLate));
        assert_eq!(replay.push(event(1, 1, 12, 15)), Ok(Enqueue::Accepted));
        replay.cancel();
        replay.cancel();
        assert_eq!(
            replay.losses,
            Losses {
                duplicate_or_stale: 1,
                late: 1,
                shed: 1,
                cancelled: 1
            }
        );
        assert_eq!(replay.drain_through(100), Err(Refusal::Cancelled));
    }

    #[test]
    fn hour_clock_alignment_and_epoch_reset() {
        let hour = 3_600_000_000;
        let markers = [
            Marker {
                local_us: 10,
                reference_us: 50,
                error_us: 12,
            },
            Marker {
                local_us: hour + 8,
                reference_us: hour + 50,
                error_us: 17,
            },
        ];
        let (time, error) = align(markers, hour / 2 + 9, 100).unwrap();
        assert_eq!(time, hour / 2 + 50);
        assert!(error >= 117);
        assert_eq!(align(markers, 5, 25), Err(Refusal::MarkerMissing));
        assert_eq!(frame_at_us(107_892, 30_000, 1001), Ok(3_599_996_400));
        let mut replay = Replay::new(16, 200_000).unwrap();
        for (src, offsets) in [
            (0, [0, 10_000, 20_000]),
            (1, [0, 21, 42]),
            (2, [0, 33_367, 66_733]),
            (3, [0, 83_452, 95_000]),
        ] {
            for (sequence, offset) in offsets.into_iter().enumerate() {
                assert_eq!(
                    replay.push(event(src, sequence as u64, hour - 100_000 + offset, hour)),
                    Ok(Enqueue::Accepted)
                );
            }
        }
        let reset = Event {
            epoch: 1,
            value: Value::Reset,
            ..event(1, 0, hour, hour)
        };
        assert_eq!(replay.push(reset), Ok(Enqueue::Accepted));
        let observed = replay.drain_through(hour).unwrap();
        assert_eq!(observed.len(), 13);
        assert_eq!(observed.last(), Some(&reset));
    }

    #[test]
    fn reset_keeps_committed_epoch_boundary_in_event_order() {
        let mut replay = Replay::new(8, 1_000).unwrap();
        assert_eq!(replay.push(event(0, 0, 100, 100)), Ok(Enqueue::Accepted));
        let reset = Event {
            epoch: 1,
            value: Value::Reset,
            ..event(0, 0, 99, 110)
        };
        assert_eq!(replay.push(reset), Err(Refusal::InvalidReset));
        assert_eq!(
            replay.push(Event {
                event_us: 110,
                ..reset
            }),
            Ok(Enqueue::Accepted)
        );
        let new_epoch = Event {
            epoch: 1,
            ..event(0, 1, 105, 120)
        };
        assert_eq!(replay.push(new_epoch), Err(Refusal::InvalidReset));
        assert_eq!(
            replay.push(event(0, 2, 115, 120)),
            Ok(Enqueue::OldOrDuplicate)
        );
        assert_eq!(
            replay
                .drain_through(120)
                .unwrap()
                .iter()
                .map(|event| event.epoch)
                .collect::<Vec<_>>(),
            [0, 1]
        );
    }

    #[test]
    fn filter_preserves_an_impulse_location_rejects_aliasing_and_respects_gaps() {
        let mut impulse = vec![Some(0.0); 1024];
        impulse[512] = Some(1.0);
        let points = downsample(&impulse, 4).unwrap();
        let peak = points
            .iter()
            .filter_map(|(i, v)| v.map(|value| (i, value)))
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .unwrap();
        assert_eq!(*peak.0, 512);
        let mut alternating: Vec<_> = (0..1024)
            .map(|i| Some(if i % 2 == 0 { 1.0 } else { -1.0 }))
            .collect();
        let result = downsample(&alternating, 4).unwrap();
        assert!(result
            .iter()
            .filter_map(|(_, v)| *v)
            .all(|v| v.abs() < 0.001));
        alternating[512] = None;
        assert_eq!(downsample(&alternating, 4).unwrap()[128], (512, None));
    }
}
