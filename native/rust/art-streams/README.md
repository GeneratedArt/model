# Offline artist stream replay

Issue [#236](https://github.com/GeneratedArt/model/issues/236). This standalone Rust 2021 crate uses
the standard library. The caller supplies timestamped fixture events and explicitly seals an event-time
range. The bounded queue orders by event time, source, epoch and sequence. A reset opens a new epoch.
Late, duplicate or stale, shed and cancelled events have separate counters. The queue is shared by
up to 32 sources. Checkpoint cloning is bounded by the queue cap and replays deterministically.

Two bracketing markers define an affine clock conversion. Reported uncertainty includes scaled source
error, the greater marker error and integer rounding. The Rust FIR is a centered windowed-sinc decimator.
Its output indices refer to input sample centers. Gaps and unsupported edges stay absent. Rational video
frame time is computed on an integer clock. The hour fixture samples short representative windows at the
declared rates and includes late arrivals and a reset. Whole-hour real acquisition and timing are unmeasured.

Run `cargo test --locked --offline --manifest-path native/rust/art-streams/Cargo.toml`. Verify
reordering, overflow, cancellation, alignment, impulse center and high-frequency rejection.
The Model source picker owns recorded OSC bytes. This crate opens no sockets. Restore the earlier
clock and replay version to roll back.

Run `cargo run --release --example hour --locked --offline --manifest-path
native/rust/art-streams/Cargo.toml` for full simulated-hour queue coverage. It processes 360,000
100 Hz ticks, a synthetic reset, 360,000 480-sample audio block markers, 107,893 rational video
ticks, and irregular weather reports. Audio markers cover the complete sample clock. The example
does not generate 172.8 million waveform samples. Injected late messages remain excluded from
canonical replay. At an epoch reset, backwards event-time boundaries are refused. The error
comparison uses known synthetic UTC-independent time and the larger source/marker uncertainty
continues to govern the reported alignment.
