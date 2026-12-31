# Independent print master QC

Issue #188. The supported pilot is one unframed, non-interlaced RGB or RGBA print. `verify` binds the expected piece, variant, release, engine, canonical crop hash, dimensions and stored byte digest. The PNG reader checks chunk order, CRCs, sRGB, scanline filters, exact decompressed length and trailing bytes using bounded buffers. Encoded input is limited to 64 MiB and dimensions to 24 million pixels. Unreviewed iCCP profiles are outside this sRGB qualification. Physical trim and inset are in thousandths of an inch. The caller supplies the target density from the approved variant. The verifier derives density from pixels and trim and applies exact aspect and inset checks.

`VerifiedMaster::verify_copy` checks the same key and streamed SHA-256 and length before a synthetic order can use the copy. A sample is rejected at entry. The oracle does not rerender, upscale, measure perceived quality or qualify a physical print.

The platform structurally admitted both the independently generated 214-byte fixture and the same PNG with its IHDR CRC changed. The Rust oracle accepts the golden PNG and rejects the changed CRC. The golden SHA-256 is `9de31586accde6d1a200ff73f9fa5b3912069cde40b36efbc15be15399aefb86`. Its scanlines were generated with Python's standard zlib and struct modules. The tests also exercise altered bytes at identical dimensions, the 3600 × 4800 product geometry, broken colour, excess decompression and absent output. [Platform verifier](https://github.com/GeneratedArt/platform/blob/dd5ce97aabc52e5c5da1db72b35eb53126b90e4d/workers/api/src/masters/verify.ts) · [Print masters contract](https://github.com/GeneratedArt/platform/blob/dd5ce97aabc52e5c5da1db72b35eb53126b90e4d/docs/contracts/print-masters.md)

Run `cargo test --locked --manifest-path native/rust/print-qc/Cargo.toml` with Rust 1.85 or later. The crate and its lockfile are standalone. No production service or CI workflow loads this package.

The local Rust 1.85.1 release build exercised the 3600 × 4800 fixture and exact-copy test 12 times. Wall-time p95 was 43.9 ms and peak child RSS was 9,216 KiB. This measures the synthetic verification test process.
