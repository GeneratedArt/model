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
