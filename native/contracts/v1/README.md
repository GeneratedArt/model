# Proposed native inference protocol v1

Issue #175. This is a fixture contract pending independent review and the single workspace integration under #2.

TypeScript owns routing, policy, rights, tool validation and its public gateway API. Python owns installed local engine adapters and tensor operations behind a supervised child. Start on CPU using the synthetic fixture. Apple Metal/MLX and Linux CUDA remain unavailable until the operator supplies approved toolchains, artifacts, and local isolation evidence. The fixture uses a standalone Rust process supervisor. Keep the same framing if measurements later justify comparing FFI or a native model library.

## Framing and lifecycle

A frame is sorted, compact JSON encoded as strict UTF-8, terminated by one LF, and at most 65,536 bytes including LF. Object keys in the schema are ASCII. All integer fields use bounded base-10 JSON integers with no exponent or leading zero. Failure to re-encode byte-for-byte rejects duplicate properties, wrong whitespace, invalid Unicode and noncanonical numbers. The schema fixes the allowed frame fields and types.

A host sends `probe` and receives `capabilities`. A v1 fixture invocation supports only `generate`. The host allocates a unique `request_id` for one worker incarnation and applies its deadline before sending the remaining budget in milliseconds. The worker starts its own monotonic timer on receipt. Chunk sequence starts at zero and grows by one. One `result` or `error` ends the request. Host and worker discard stale, unknown and post-terminal responses. A host may send `cancel` on an incomplete invocation. After cancellation the host refuses late results and confirms process disposal before releasing any reservation. Missing terminal frames count as worker failure.

A fixture result carries `synthetic` evidence. The wire's provenance field does not confer trust. #185 must independently bind a real dispatch to the actual adapter, process, artifacts and enforced offline boundary. Requests carry allowlisted identities and message data. The peer does not choose file paths, URLs, credentials, binaries or tool commands. Use stdin/stdout solely for framing and emit only redacted diagnostics to stderr.

## Reproduction and migration

From the checkout root, run `node --test native/contracts/v1/check.mjs` and `python3 -B -m unittest discover -s native/contracts/v1`. Both consume the same fixtures and reject malformed input, unsupported versions and overflow. `<oversize>` in the vector table expands to 65,536 bytes of ASCII data.

Run the nonempty native test lanes with `python3 -B native/contracts/v1/check-python.py` and `bash native/contracts/v1/check-rust.sh`. Both refuse an empty selection.

The #2 root integration will register the native subtrees, define separate nonempty Python and Rust test selections, verify deliberate failure propagation, ignore local caches and native build outputs, and record owner-approved runtime versions, locked offline dependency sets, and a dependency inventory. This proposal has no external dependencies. A supported engine should ship only compatible, checksum-pinned local artifacts and use an explicit capability response on unsupported devices. Retained CI and existing gateway APIs continue to apply. Enable a native adapter only after the protocol, trust evidence and rollback behavior have been accepted.

Run `python3 -B native/contracts/v1/benchmark.py` to compare direct Python decoding with one local stdio child on the same invocation frame. It times ten first exchanges and 200 warmed exchanges, records peak child RSS on Linux, and verifies that a malformed in-bound frame is rejected without poisoning the next frame. The numbers describe CPU fixture transport and parsing. Run the [fixture worker benchmark](../../python/runtime/README.md) to compare direct Python stdio and Rust supervision. Real inference engines, Metal and CUDA are unmeasured.
