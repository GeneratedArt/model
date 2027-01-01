# Deterministic creative core

Issue [#180](https://github.com/GeneratedArt/model/issues/180). This standalone Rust 2021 crate uses
no external dependencies or unsafe code. It preserves the first-eight-hex Mulberry32 stream and
keeps the full token identity with the existing host. It also provides bounded integer winding area,
a finite f64 normalization primitive, and canonical bytes for its own integer-only envelope.
Existing manifests and JCS hashing stay in their owners' packages.

With a qualified Rust toolchain, run
`cargo test --locked --offline --manifest-path native/rust/creative-core/Cargo.toml`, then
`GART_RUN_RENDER_RUST=1 pnpm test bench/motion/test/native-vectors.test.ts` for Python and TypeScript parity.
The CLI accepts `words-v1 <full-token-hash> <count>`. Oversized requests or invalid token forms
refuse before allocating. The versioned command returns canonical JSON and exits 2 with a stable
error code for invalid requests. Roll back by continuing to use the existing TypeScript kernels.

For CPU timing, run `cargo run --release --locked --offline --manifest-path native/rust/creative-core/Cargo.toml --example seed_timing`
and `node native/rust/creative-core/benchmark.mjs` from the repository root. Compare the tail word
per size before comparing the first in-process duration, median, p95 and Linux process peak RSS.
Both commands time generating and allocating the words. Process start, compilation, encoding and
validation are outside the timed interval. Peak RSS includes each runtime. Use the independent
Python vectors for correctness and keep fixture timings separate from application performance.

The `raster-v1 <kind> <width> <height> <u32 seed>` command exposes integer workloads
`blur-x`, `blur`, `feedback`, `particles` and `reduction`. It returns each ordered pass as
`{id, values}`, with unsigned words in row-major order. Axes are bounded to 256 and reduction
accepts at most 256 input samples. Values in the kernel inputs are limited to 0–255.
The fixture comparison digests encode words in little-endian order.

Run the `raster_timing` release example for cold, median, p95 and process peak RSS across the
three extents and two pass counts. It times checked fixture input generation and in-process
execution including allocation. CLI start and JSON are outside the measured interval.
Run `GART_RASTER_RUST_BINARY=/absolute/path/to/creative-core pnpm test bench/gpu-pipelines`
to compare the Rust command with the TypeScript oracle. The Python render benchmark independently
compares its bytes at all six sizing and pass-count settings.
