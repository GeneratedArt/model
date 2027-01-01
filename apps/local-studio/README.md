# Local studio doctor

The local studio checks installation, authorization, artifact and tokenizer identity, and available system RAM separately. A clean checkout reports `profile_missing` and starts no child.

```bash
node apps/local-studio/src/cli.ts doctor --json
node apps/local-studio/src/cli.ts run --profile fixture --task source-symbol
```

The opt-in Linux profile runs the repository-authored CPU fixtures in a private network namespace. The host needs Node 22.24 or compatible type stripping, Python 3.12, Rust 1.85 or newer, and the system `unshare`, `setpriv` and `prlimit` helpers at their usual `/usr/bin` paths. If user namespaces are disabled, the supervisor refuses execution.

## First run

From a clean checkout, build with the already installed Rust toolchain. Use a user-private directory for build output. Pin the digests after reviewing the binaries from that toolchain.

```bash
umask 077
export CARGO_TARGET_DIR="$(mktemp -d)"
cargo build --offline --locked --manifest-path native/rust/inference-supervisor/Cargo.toml
export GART_FIXTURE_PYTHON="$(realpath "$(command -v python3)")"
export GART_FIXTURE_SUPERVISOR="$CARGO_TARGET_DIR/debug/generatedart-inference-supervisor"
export GART_FIXTURE_PYTHON_SHA256="$(sha256sum "$GART_FIXTURE_PYTHON" | cut -d' ' -f1)"
export GART_FIXTURE_SUPERVISOR_SHA256="$(sha256sum "$GART_FIXTURE_SUPERVISOR" | cut -d' ' -f1)"
export GART_FIXTURE_EXPIRES_AT_MS="$(date -d '+15 minutes' +%s)000"
node apps/local-studio/src/cli.ts doctor --json --profile fixture
node apps/local-studio/src/cli.ts run --profile fixture --task source-symbol
node apps/local-studio/src/cli.ts run --profile fixture --task palette
```

Expected results are `fixture.ts:12 paintShape` with two fixture tokens and `#123C53 #EAB64A #F4F0E7` with three. Both pass through the existing gateway and v1 worker protocol. The output includes gateway timing and the request, installation and artifact identities. The worker streams through a bounded pipe. The host makes the checked result visible after the supervisor has reaped the worker.

The doctor reports candidate hardware from Apple Silicon architecture and Linux NVIDIA device nodes. That probe does not exercise Metal, CUDA, drivers or inference engines. On Linux the fixture memory sample uses system RAM headroom and the visible cgroup v2 memory ceiling when available. `python3 -I -B native/python/runtime/engine_probe.py` reports locally installed package metadata.

## Cancellation and recovery

Send SIGINT or SIGTERM to the running CLI. The studio cancels the request and closes the supervisor input. The supervisor kills and reaps a worker that is still active. The standalone `stop` command reports idle because there is no listener or detached studio service. A host embedding the studio can call `stop()` on its live instance and inject its shared `DeviceAdmission` for render and inference reservations. Separate CLI processes have independent brokers.

If the grant expired, explicitly authorize another short fixture session. If a digest changed, verify the intended build and artifacts before configuring a new profile. If namespace enforcement is unavailable, choose an authorized Linux host that supports it. Remove the `GART_FIXTURE_*` environment entries to disable the profile, or invoke the doctor without a profile. No engine package or model needs to be downloaded for first run. See [runtime evidence and follow-up](RUNTIME-EVIDENCE.md).

## Approved Linux CPU GGUF pilot

The optional pilot runs a single raw text completion using a reviewed
`llama-cpp-python` CPU installation. It binds an expiring on-host approval to
an exact project, machine, Python and supervisor binaries, worker source,
engine package files, model revision, license evidence and weights. The GGUF
contains its tokenizer, so the weights digest also pins the tokenizer container.
The pilot supports one user message, greedy text generation and one request per
process. Route it explicitly to reasoning, code or creative code. Vision,
embeddings, reranking and callable tool proposals need separate qualified paths.

On an authorized Linux x64 host, build the supervisor as above. Use the already
installed Python which owns the reviewed offline CPU engine. Verify its
provenance and native dependencies separately. The following commands report
identity without loading a model. Keep the output private.

```bash
node apps/local-studio/src/neural-cli.ts identity
/usr/bin/unshare --user --map-root-user --net -- \
  "$GART_FIXTURE_PYTHON" -I -B native/python/runtime/worker.py --llama-package
sha256sum "$GART_FIXTURE_PYTHON" "$GART_FIXTURE_SUPERVISOR" "$APPROVED_GGUF" "$APPROVED_LICENSE"
```

Create a user-owned mode-0600 JSON file outside Git following
`NeuralApproval` in [neural.ts](src/neural.ts). Use schema
`generatedart.cpu-gguf-approval/v1`, the reported identities and SHA-256
hex without a prefix. Pin the authorized model family, exact release
revision, precision, permitted purpose `local-inference`, observed host
memory budget and a short expiry in Unix milliseconds. Use
`tokenizerFormat: "gguf-embedded"`, `decoding: "greedy-raw-text"`,
`modalities: ["text"]` and `toolCalling: "unsupported"`. Confirm the GGUF
and license files are in the private store and that the operator actually
approved the model, license and host. Give the worker a context up to 4096,
a deadline up to 300 seconds and an address-space budget big enough for
the resident weights, tokenizer, native library and KV cache.

```bash
node apps/local-studio/src/neural-cli.ts doctor "$PRIVATE_GGUF_APPROVAL"
node apps/local-studio/src/neural-cli.ts run "$PRIVATE_GGUF_APPROVAL"
```

The doctor verifies installation and checks the namespace prerequisite.
The worker verifies the exact GGUF bytes on the file handle before loading it.
The host releases a result after the supervisor reports teardown. The
native first-token measurement includes artifact verification, model load
and prefill. Gateway delivery timings include buffering and cleanup. The
pilot deliberately reloads the model for each request. Warm-resident
benchmark cells still require a persistent approved worker. The CPU profile
uses a new network namespace and a trusted, fixed native executable and
library closure. It gives the process read access under the invoking
account. Use a dedicated approved host account with access limited to the
needed installation and model files.

To stop, send SIGINT or SIGTERM, then check the supervisor's teardown
evidence. To revoke, remove the private approval. The gateway re-reads it
before launch and before releasing a result. An uncertain teardown reserves
the device until reconciliation. No approval or engine is bundled.
