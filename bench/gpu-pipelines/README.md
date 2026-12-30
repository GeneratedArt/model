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
