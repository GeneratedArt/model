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
