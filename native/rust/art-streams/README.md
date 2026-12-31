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
