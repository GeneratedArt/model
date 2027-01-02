# Native creative targets

Issue [#267](https://github.com/GeneratedArt/model/issues/267). Run `pnpm test bench/native-creative-targets`.
The shared particle workload uses a fixed 60 Hz simulation, signed 1/256-pixel positions,
an explicit unsigned initial state and indexed input events. For the 96 × 64 fixture, input
(11, 38) at the final tick leaves particle zero at subpixel position (2816, 9728).
The matrix covers two viewport sizes and three population sizes in the reference implementation.

`nativeProjects` emits an openFrameworks 0.12.0 app and a Rust wgpu 27.0.1 upload and draw adapter.
The wgpu adapter needs a caller-owned point-list pipeline, device and render target. Point
rasterization and openFrameworks discs have different coverage. Both hosts still need instrumented
input, resize/recovery and cleanup receipts. Lifecycle fixtures reject wrong generations and bound
restart attempts. Scaling can halve particle count or resolution after artist approval. Keep the
original workload to reverse either reduction.

Runtime comparisons need isolated SDKs and an approved adapter. Renderer startup, soak, the
browser baseline and GPU timings remain open. Native target rankings require measured host evidence.

```bash
node bench/native-creative-targets/src/experiment.ts
```

The experiment builds the fixed C++17 and Rust CPU drivers from the same kernel files used in source
emission. Set `GART_RUSTC` to an approved local compiler path if `rustc` is absent from PATH.
The first process and two subsequent processes run all six cases. Each initialization and update
is timed separately and the final signed coordinates and velocities must exactly match the
TypeScript reference. These are CPU measurements. SDK-linked render or soak results and GPU
memory remain unavailable.

The C++ app can carry a frozen pointer-event replay with its own digest. The independent sculpture
fixture exports a shared GLB mesh with 64 instances and preserves their IDs on readback. A
different seed changes heights. SDK hosts must still render that payload and qualify renderer
cleanup, restart and performance. Discard the replay or restore its prior digest to undo it.

The experiment also compiles the generated Rust 2024 replay module for a fixed 16-particle,
48-tick installation. Its final state must exactly match the TypeScript reference, including
pointer samples on ticks zero and 47. The generated `replay.rs` owns the tick boundary and
input sequence. The graphics host owns the device, window and upload lifecycle. Rendering
qualification still requires the installed SDK, compatible device and observed graphics output.
