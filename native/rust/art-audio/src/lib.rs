#![forbid(unsafe_code)]
use std::collections::BTreeSet;
use std::f64::consts::TAU;

mod dsp;
use dsp::VoiceState;

pub mod graph;
pub mod spectrum;
pub mod study;
pub mod wav;

pub const MAX_VOICES: usize = 12;
pub const MAX_GRAINS: usize = 8;
pub const MAX_BLOCK: usize = 4096;
const MAX_FRAMES_OF_WORK: u64 = 12_000_000;
const LIMIT: f64 = 0.96;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    SampleRate,
    FrameBudget,
    VoiceBudget,
    GrainBudget,
    ControlRange,
    EventOrder,
    UnstableResonance,
    Nyquist,
    BufferBudget,
    InvalidClock,
    NonFinite,
    SpectrumBudget,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Layout {
    Mono,
    Stereo,
}

impl Layout {
    pub fn channels(self) -> usize {
        match self {
            Self::Mono => 1,
            Self::Stereo => 2,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Tone {
    pub harmonic: u8,
    pub weight: f64,
}

#[derive(Clone, Debug)]
pub enum Oscillator {
    Additive(Vec<Tone>),
    Wavetable(Vec<Tone>),
    AmplitudeMod {
        tones: Vec<Tone>,
        rate_hz: f64,
        depth: f64,
    },
    FrequencyMod {
        tones: Vec<Tone>,
        rate_hz: f64,
        deviation_hz: f64,
    },
    Noise,
    Resonator {
        modes: Vec<Tone>,
        radius: f64,
    },
    Grains {
        duration_frames: u32,
        rate_hz: f64,
        source: Vec<Tone>,
    },
}

impl Oscillator {
    fn highest(&self, rate: u32) -> Result<u8, Refusal> {
        let tones = match self {
            Self::Noise => return Ok(1),
            Self::Additive(tones) | Self::Wavetable(tones) => tones,
            Self::AmplitudeMod {
                tones,
                rate_hz,
                depth,
            } => {
                if !within(*rate_hz, 1., 400.) || !within(*depth, 0., 1.) {
                    return Err(Refusal::ControlRange);
                }
                tones
            }
            Self::FrequencyMod {
                tones,
                rate_hz,
                deviation_hz,
            } => {
                if !within(*rate_hz, 1., 400.) || !within(*deviation_hz, 0., *rate_hz * 2.) {
                    return Err(Refusal::ControlRange);
                }
                tones
            }
            Self::Resonator { modes, radius } => {
                if !within(*radius, 0., 0.9995) {
                    return Err(Refusal::UnstableResonance);
                }
                modes
            }
            Self::Grains {
                duration_frames,
                rate_hz,
                source,
            } => {
                if !within(*rate_hz, 1., 160.)
                    || *duration_frames < 32
                    || *duration_frames > rate / 4
                {
                    return Err(Refusal::GrainBudget);
                }
                let interval = (f64::from(rate) / rate_hz).round() as u32;
                if duration_frames.div_ceil(interval) > MAX_GRAINS as u32 {
                    return Err(Refusal::GrainBudget);
                }
                source
            }
        };
        if tones.is_empty()
            || tones.len() > 8
            || tones
                .iter()
                .any(|t| t.harmonic == 0 || !within(t.weight, -1., 1.))
            || tones.iter().map(|t| t.weight.abs()).sum::<f64>() > 1.
        {
            return Err(Refusal::ControlRange);
        }
        Ok(tones.iter().map(|t| t.harmonic).max().unwrap_or(1))
    }
}

#[derive(Clone, Debug)]
pub struct Voice {
    pub id: u16,
    pub start: u64,
    pub end: u64,
    pub attack: u32,
    pub release: u32,
    pub frequency_hz: f64,
    pub phase_cycles: f64,
    pub pan: f64,
    pub gain: f64,
    pub oscillator: Oscillator,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Parameter {
    Frequency,
    Gain,
    Pan,
}

#[derive(Clone, Copy, Debug)]
pub struct Cue {
    pub sample: u64,
    pub voice: u16,
    pub parameter: Parameter,
    pub value: f64,
    pub ramp: u32,
}

#[derive(Clone, Debug)]
pub struct Score {
    pub rate: u32,
    pub frames: u64,
    pub layout: Layout,
    pub seed: u64,
    pub mute: bool,
    pub voices: Vec<Voice>,
    pub cues: Vec<Cue>,
}

fn within(n: f64, lo: f64, hi: f64) -> bool {
    n.is_finite() && lo <= n && n <= hi
}

fn frequency(value: f64, highest: u8, rate: u32, oscillator: &Oscillator) -> Result<(), Refusal> {
    let (guard, minimum) = match oscillator {
        Oscillator::AmplitudeMod { rate_hz, .. } => (*rate_hz, 1.),
        Oscillator::FrequencyMod {
            rate_hz,
            deviation_hz,
            ..
        } => {
            if f64::from(highest) * deviation_hz / rate_hz > 2. {
                return Err(Refusal::Nyquist);
            }
            // Narrowband index <= 2. Reserve ten sidebands, with diminishing residual energy beyond that bound.
            (10. * rate_hz, 1. + deviation_hz)
        }
        _ => (0., 1.),
    };
    if !within(
        value,
        minimum,
        (f64::from(rate) * 0.45 - guard) / f64::from(highest),
    ) {
        return Err(Refusal::Nyquist);
    }
    Ok(())
}

impl Score {
    pub fn validate(&self) -> Result<(), Refusal> {
        if !matches!(self.rate, 44_100 | 48_000) {
            return Err(Refusal::SampleRate);
        }
        if !(2..=u64::from(self.rate) * 30).contains(&self.frames) {
            return Err(Refusal::FrameBudget);
        }
        if self.voices.len() > MAX_VOICES
            || self.frames * self.voices.len() as u64 > MAX_FRAMES_OF_WORK
            || self.cues.len() > 1024
        {
            return Err(Refusal::VoiceBudget);
        }
        let mut ids = BTreeSet::new();
        let mut harmonics = Vec::new();
        for v in &self.voices {
            if !ids.insert(v.id)
                || v.start >= v.end
                || v.end > self.frames
                || u64::from(v.attack) + u64::from(v.release) >= v.end - v.start
                || v.attack == 0
                || v.release == 0
                || !within(v.gain, 0., 0.5)
                || !within(v.pan, -1., 1.)
                || !within(v.phase_cycles, -1., 1.)
            {
                return Err(Refusal::ControlRange);
            }
            let highest = v.oscillator.highest(self.rate)?;
            frequency(v.frequency_hz, highest, self.rate, &v.oscillator)?;
            harmonics.push(highest);
        }
        let mut previous = None;
        for c in &self.cues {
            let at = (c.sample, c.voice, c.parameter);
            if previous.is_some_and(|last| at <= last) {
                return Err(Refusal::EventOrder);
            }
            previous = Some(at);
            let i = self
                .voices
                .iter()
                .position(|v| v.id == c.voice)
                .ok_or(Refusal::ControlRange)?;
            let v = &self.voices[i];
            if c.sample < v.start || c.sample >= v.end || c.ramp > self.rate {
                return Err(Refusal::ControlRange);
            }
            match c.parameter {
                Parameter::Frequency => frequency(c.value, harmonics[i], self.rate, &v.oscillator)?,
                Parameter::Gain if within(c.value, 0., 0.5) => (),
                Parameter::Pan if within(c.value, -1., 1.) => (),
                _ => return Err(Refusal::ControlRange),
            }
        }
        Ok(())
    }
}

/// Display frame start on the canonical audio clock, rounded down.
pub fn sample_at_frame(
    frame: u64,
    rate: u32,
    numerator: u32,
    denominator: u32,
) -> Result<u64, Refusal> {
    if rate == 0 || numerator == 0 || denominator == 0 {
        return Err(Refusal::InvalidClock);
    }
    u64::try_from(
        u128::from(frame) * u128::from(rate) * u128::from(denominator) / u128::from(numerator),
    )
    .map_err(|_| Refusal::InvalidClock)
}

/// Earliest audio sample that must not precede the observation's availability.
/// Use an explicit time-scale ratio so phase alignment does not round twice.
pub fn sample_at_observation(
    elapsed_us: u64,
    rate: u32,
    scale_numerator: u32,
    scale_denominator: u32,
) -> Result<u64, Refusal> {
    if rate == 0 || scale_numerator == 0 || scale_denominator == 0 {
        return Err(Refusal::InvalidClock);
    }
    let numerator = u128::from(elapsed_us) * u128::from(rate) * u128::from(scale_numerator);
    let denominator = 1_000_000 * u128::from(scale_denominator);
    u64::try_from(numerator.div_ceil(denominator)).map_err(|_| Refusal::InvalidClock)
}

pub fn pan_from_azimuth(degrees: f64) -> Result<f64, Refusal> {
    if !within(degrees, -180., 180.) {
        return Err(Refusal::ControlRange);
    }
    Ok(degrees.to_radians().sin())
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Meter {
    pub peak: f64,
    pub limit_count: u64,
    pub sample_sum: f64,
    pub samples: u64,
}

#[derive(Clone, Copy, Default)]
struct Dc {
    last_x: f64,
    last_y: f64,
}

impl Dc {
    fn filter(&mut self, value: f64, coefficient: f64) -> f64 {
        self.last_y = value - self.last_x + coefficient * self.last_y;
        self.last_x = value;
        self.last_y
    }
}

pub struct Engine<'a> {
    score: &'a Score,
    voices: Vec<VoiceState>,
    cursor: u64,
    next_cue: usize,
    dc: [Dc; 2],
    dc_coefficient: f64,
    stop_at: Option<u64>,
    pub meters: [Meter; 2],
}

impl<'a> Engine<'a> {
    pub fn new(score: &'a Score) -> Result<Self, Refusal> {
        score.validate()?;
        Ok(Self {
            score,
            voices: score
                .voices
                .iter()
                .map(|v| VoiceState::new(v, score.rate, score.seed))
                .collect(),
            cursor: 0,
            next_cue: 0,
            dc: [Dc::default(); 2],
            dc_coefficient: (-TAU * 8. / f64::from(score.rate)).exp(),
            stop_at: None,
            meters: [Meter::default(); 2],
        })
    }

    pub fn position(&self) -> u64 {
        self.cursor
    }

    pub fn cancel(&mut self) {
        self.stop_at.get_or_insert(self.cursor);
    }

    pub fn frames_remaining(&self) -> u64 {
        let fade = u64::from(self.score.rate / 200);
        let end = self
            .stop_at
            .map_or(self.score.frames, |s| self.score.frames.min(s + fade));
        end.saturating_sub(self.cursor)
    }

    pub fn seek(&mut self, target: u64) -> Result<(), Refusal> {
        if target > self.score.frames {
            return Err(Refusal::FrameBudget);
        }
        *self = Self::new(self.score)?;
        let mut scratch = vec![0.; MAX_BLOCK * self.score.layout.channels()];
        while self.cursor < target {
            let samples = (target - self.cursor).min(MAX_BLOCK as u64) as usize
                * self.score.layout.channels();
            self.render(&mut scratch[..samples])?;
        }
        Ok(())
    }

    pub fn render(&mut self, output: &mut [f32]) -> Result<usize, Refusal> {
        let channels = self.score.layout.channels();
        if output.is_empty() || output.len() % channels != 0 || output.len() / channels > MAX_BLOCK
        {
            return Err(Refusal::BufferBudget);
        }
        let count = self
            .frames_remaining()
            .min((output.len() / channels) as u64) as usize;
        output.fill(0.);
        for frame in output.chunks_exact_mut(channels).take(count) {
            while let Some(c) = self
                .score
                .cues
                .get(self.next_cue)
                .filter(|c| c.sample == self.cursor)
            {
                let i = self
                    .score
                    .voices
                    .iter()
                    .position(|v| v.id == c.voice)
                    .ok_or(Refusal::ControlRange)?;
                let ramp = match c.parameter {
                    Parameter::Frequency => &mut self.voices[i].frequency,
                    Parameter::Gain => &mut self.voices[i].gain,
                    Parameter::Pan => &mut self.voices[i].pan,
                };
                ramp.set(c.value, c.ramp);
                self.next_cue += 1;
            }
            let mut values = [0., 0.];
            if !self.score.mute {
                for (v, state) in self.score.voices.iter().zip(&mut self.voices) {
                    if (v.start..v.end).contains(&self.cursor) {
                        let age = self.cursor - v.start;
                        let remaining = v.end - self.cursor - 1;
                        let envelope = (age as f64 / f64::from(v.attack))
                            .min(remaining as f64 / f64::from(v.release))
                            .min(1.);
                        let (l, r) = state.sample(self.score.rate, envelope);
                        values[0] += l;
                        values[1] += r;
                    }
                }
            }
            if channels == 1 {
                values[0] = (values[0] + values[1]) * 0.5;
            }
            let fade = f64::from(self.score.rate / 200 - 1);
            let edge = (self.frames_remaining() - 1).min(self.cursor) as f64;
            let smooth = (edge / fade).min(1.);
            for (i, dst) in frame.iter_mut().enumerate() {
                let value = self.dc[i].filter(values[i], self.dc_coefficient) * smooth;
                if !value.is_finite() {
                    return Err(Refusal::NonFinite);
                }
                let meter = &mut self.meters[i];
                meter.limit_count += u64::from(value.abs() > LIMIT);
                let sample = value.clamp(-LIMIT, LIMIT);
                meter.peak = meter.peak.max(sample.abs());
                meter.sample_sum += sample;
                meter.samples += 1;
                *dst = sample as f32;
            }
            self.cursor += 1;
        }
        Ok(count)
    }
}
