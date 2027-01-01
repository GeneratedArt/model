# Fixed-tick interaction replay

Issue [#210](https://github.com/GeneratedArt/model/issues/210). Run `pnpm test bench/motion`.
The v1 silent trace uses a 120 Hz integer simulation clock with separate presentation.
Explicitly ordered pointer, touch, key, MIDI value, envelope, resize and context events drive simulation.
At 24, 30 and 60 fps, presentation frame 60/120 reaches identical state even when earlier display frames
are dropped. Reduced motion returns one static checkpoint.

Missing contact release, duplicate input or a broken endpoint rejects the corresponding replay.
The analytic loop measures both position and velocity at its seam. Seek is replay from the original trace.
A context restore resets the feedback state without changing the trace. Declarative sampler timing is
separate from native input latency. Restore the earlier trace and control digest to roll back.

## Rational playback and feedback

`prepareMotion` binds a trace to a frame count and rational rate. A 48-frame
30000/1001 fps edit needs 193 ticks at 120 Hz, with exact integer quotients and remainders.
The presentation timestamp stays separate from interpolated control values. Pause and seek
read immutable state. Reduced motion keeps the initial state, and a frame sampled during
a context loss has an explicit unavailable outcome.

`motionFieldAt` presents an original bounded CPU particle and feedback study. The
x and y seeds are independent. Two byte planes hold feedback, clear on simulated context
loss and are recreated for a seek. A 24 × 16 field uses 768 bytes of feedback storage.
A dropped presentation frame never substitutes for the corresponding physics tick.
The geometry state and optional PTS-to-control mapping are consumed by the procedural
video pipeline. No live-input device or hardware latency is implied.
