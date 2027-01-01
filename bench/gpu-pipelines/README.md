# GPU pipeline fixtures

Issue [#202](https://github.com/GeneratedArt/model/issues/202). Run `pnpm test bench/gpu-pipelines`.
The pass graph validates access, declared formats, sample counts, dependencies, workgroup extent and live
allocation bounds before opening a page. A ping-pong pass needs distinct textures. A missing input,
read/write alias or over-budget workload refuses dispatch.

Original fixtures cover displacement, instancing, separable blur, feedback, particle update and reduction.
The 11 × 7 update dispatches two workgroups in each image axis and bounds-checks its tail. CPU checks
pin the first divergent pass. Chromium reads the original integer GLSL and WGSL fixtures back through the
existing browser lab. The vertex fixture observes three displaced instances. Production assets and arbitrary
shader text are outside this fixture runner.

Run the optional browser cases with `GART_RUN_RENDER_MATRIX=1` and an installed Playwright and Chromium.
Software adapters remain labelled with their observed names. Timing, driver memory and physical qualification
have distinct evidence. Restore the prior pass graph and shader revision to roll back.

## Paired pass readback

`inspectDevice(lab, "blur", 11, 7, 17, undefined, "webgpu")` runs the horizontal and
vertical integer passes on a tiled compute pipeline. The WebGL2 equivalent uses two framebuffer
attachments in sequence. Both must match the independent CPU bytes at each pass. Reports contain
the first divergent pass and word, the little-endian SHA-256 digest and maximum integer delta.
Feedback uses a distinct output allocation for each readback and feeds frame one into frame two.
At 11 × 7 the WebGPU blur graph fits within 1,000 bytes, but the actual input, uniforms, outputs
and staging require 1,572 bytes. The browser lane refuses that request before opening a page.

Run `node bench/gpu-pipelines/src/paired-benchmark.ts` with the approved sandboxed Chromium
profile to collect the paired three-resolution matrix, authored fields and repairs. Each timing
includes context or device setup, compilation, allocation, execution and readback. The first
observation and the median/p95 of 20 repetitions are reported separately. Repetitions create fresh
contexts and can reuse browser or driver caches. Device timer and driver memory are unavailable
in this lane. WebGL bytes count texture storage, while WebGPU bytes include staging and uniforms.
The graph estimates peak logically live storage separately from browser allocations.

The integer passes require exact agreement. The floating-point field lane uses per-effect RGBA8
thresholds fixed in shader authoring. Adapter fingerprints include browser identity, reported
adapter and features. Both APIs on SwiftShader share a software implementation.
See [progress and runtime availability](PROGRESS.md).
