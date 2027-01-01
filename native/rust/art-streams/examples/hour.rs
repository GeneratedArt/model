//! Run a complete simulated hour. The sound lane carries sample range markers.
use generatedart_art_streams::{align, frame_at_us, Enqueue, Event, Marker, Replay, Value};

const HOUR: u64 = 3_600_000_000;
const TICK: u64 = 10_000;
const AUDIO_RATE: u64 = 48_000;
const AUDIO_BLOCK: u64 = AUDIO_RATE / 100;
const RESET: u64 = HOUR / 2;
const QUEUE_LIMIT: usize = 96;
const LATENESS: u64 = 80_000;

fn send(
    replay: &mut Replay,
    source: u8,
    sequence: u64,
    epoch: u32,
    event_us: u64,
    arrival_us: u64,
    value: Value,
) -> Enqueue {
    replay
        .push(Event {
            source,
            sequence,
            epoch,
            event_us,
            arrival_us,
            uncertainty_us: 25,
            value,
        })
        .expect("validated fixture")
}

fn device_time(reference_elapsed_us: u64) -> u64 {
    400 + reference_elapsed_us + reference_elapsed_us * 75 / 1_000_000
}

fn simulated_hour() -> (usize, [u64; 5], u64) {
    let markers = |start| {
        [0, RESET].map(|elapsed| Marker {
            local_us: device_time(elapsed),
            reference_us: start + elapsed,
            error_us: 50,
        })
    };
    let mut replay = Replay::new(QUEUE_LIMIT, LATENESS).unwrap();
    let mut counts = [0; 5];
    let mut high_water = 0;
    let mut max_error = 0;
    let mut frame = 0;
    let mut weather_at = 9_700_000;
    let mut weather = 0;
    let mut last_key = None;
    for tick in 0..HOUR / TICK {
        let now = tick * TICK;
        let epoch = u32::from(now >= RESET);
        let elapsed = now - u64::from(epoch) * RESET;
        let (aligned, bound) = align(markers(now - elapsed), device_time(elapsed), 25).unwrap();
        let error = aligned.abs_diff(now);
        assert!(error <= bound && bound >= 75);
        max_error = max_error.max(error);
        if now == RESET {
            assert_eq!(
                send(&mut replay, 0, 0, epoch, now, now, Value::Reset),
                Enqueue::Accepted
            );
        }
        let inertial_sequence = elapsed / TICK + u64::from(epoch);
        assert_eq!(
            send(
                &mut replay,
                0,
                inertial_sequence,
                epoch,
                aligned,
                now,
                Value::Measured(5)
            ),
            Enqueue::Accepted
        );
        assert_eq!(
            send(
                &mut replay,
                1,
                tick,
                0,
                now,
                now,
                Value::Measured(AUDIO_BLOCK as i32)
            ),
            Enqueue::Accepted
        );
        // Each rational frame enters the same event-time queue once.
        while frame_at_us(frame, 30_000, 1001).unwrap() <= now {
            let at = frame_at_us(frame, 30_000, 1001).unwrap();
            assert_eq!(
                send(
                    &mut replay,
                    2,
                    u64::from(frame),
                    0,
                    at,
                    now,
                    Value::Measured(1)
                ),
                Enqueue::Accepted
            );
            frame += 1;
        }
        if weather_at <= now {
            assert_eq!(
                send(
                    &mut replay,
                    3,
                    weather,
                    0,
                    weather_at,
                    now,
                    Value::Measured(1)
                ),
                Enqueue::Accepted
            );
            weather += 1;
            weather_at += 13_400_000 + (weather % 4) * 517_000;
        }
        if tick % 6_000 == 50 {
            assert_eq!(
                send(&mut replay, 4, tick, 0, now - 100_000, now, Value::Missing),
                Enqueue::TooLate
            );
        }
        high_water = high_water.max(replay.pending_len());
        for event in replay.drain_through(now.saturating_sub(LATENESS)).unwrap() {
            let key = (event.event_us, event.source, event.epoch, event.sequence);
            assert!(last_key.is_none_or(|last| key > last));
            last_key = Some(key);
            counts[usize::from(event.source)] += 1;
        }
    }
    // A final picture timestamp can fall inside the last audio block.
    while frame_at_us(frame, 30_000, 1001).unwrap() < HOUR {
        let at = frame_at_us(frame, 30_000, 1001).unwrap();
        assert_eq!(
            send(
                &mut replay,
                2,
                u64::from(frame),
                0,
                at,
                HOUR,
                Value::Measured(1)
            ),
            Enqueue::Accepted
        );
        frame += 1;
    }
    for event in replay.drain_through(HOUR).unwrap() {
        let key = (event.event_us, event.source, event.epoch, event.sequence);
        assert!(last_key.is_none_or(|last| key > last));
        last_key = Some(key);
        counts[usize::from(event.source)] += 1;
    }
    assert_eq!(replay.losses.late, 60);
    assert_eq!(replay.losses.shed, 0);
    (high_water, counts, max_error)
}

fn main() {
    let (peak, counts, error) = simulated_hour();
    assert_eq!(
        (counts[0], counts[1], counts[2], counts[4]),
        (360_001, 360_000, 107_893, 0)
    );
    assert_eq!(counts[1] * AUDIO_BLOCK, HOUR * AUDIO_RATE / 1_000_000);
    println!("simulated: inertial-plus-reset={} audio-blocks={} represented-audio-samples={} video-ticks={} weather={} peak-pending={} max-clock-error-us={}",
        counts[0], counts[1], counts[1] * AUDIO_BLOCK, counts[2], counts[3], peak, error);
}

#[test]
fn hour_covers_complete_sample_block_and_video_clocks() {
    main();
}
