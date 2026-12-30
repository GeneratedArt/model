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

Runtime comparisons need isolated SDKs and an approved adapter. Soak, cold and warm runs, the
instanced sculpture, browser baseline and CPU/GPU timings remain open. No native timing rank is recorded.
