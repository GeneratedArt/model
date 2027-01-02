# Rendering benchmark matrix

Issue [#187](https://github.com/GeneratedArt/model/issues/187). Run `python3 -B native/python/render-bench/bench.py`.
The CPU matrix covers 32 × 24, 64 × 48 and 128 × 96 at two pass counts. It records exact bytes,
cold latency, median, p95 and process RSS with fixed seed and input dimensions. The CPU parity
wrapper runs with `pnpm test bench/gpu-pipelines`.

For the browser matrix use the original fixtures in #202 and the existing ShaderLab timings.
Keep observations bound to the browser and driver information, with software devices reported separately.
Missing hardware remains unavailable. Invalid extents and workloads refuse before running. Restore the
earlier fixture dimensions and digest to reproduce previous observations.

The fixed six-cell browser timing command is `node bench/gpu-pipelines/src/benchmark.ts`
with Playwright and sandboxed Chromium installed. It takes 24 post-warmup samples per cell
and records actual adapters, reported fragment precision, CPU comparisons and allocation estimates.

Pass `--rust-binary /absolute/path/to/creative-core` to validate the Rust render kernels against
independent Python words and byte digests. The Rust `raster_timing` release example measures the
matching extents and pass counts separately. These CPU workloads include allocation and omit
process startup. Python and Rust account for different fixture preparation work, so use each
timing as a baseline for its own implementation.

`python3 -B native/python/render-bench/host_devices.py` inventories actual Linux DRM and compute
device endpoints through the operating system. It initializes no driver and always leaves workload
qualification pending. The operator must independently pair any endpoint with the approved backend,
runtime and canonical device pool. This diagnostic can run before an execution host is available.

The `--rust-binary` conformance command also compares both sequential feedback frames
at the three frozen extents against an independent Python history oracle. It records SHA-256 of
the same little-endian u32 interim readbacks used by the browser benchmark.
