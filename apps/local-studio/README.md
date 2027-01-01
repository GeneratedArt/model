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

## Commission an approved Linux CPU GGUF model

Use a dedicated Linux x64 account with access limited to the approved installation, model, and license. Use Python 3.12 and the Linux helpers above. The neural profile requires a `setpriv` build with `--seccomp-filter` and working unprivileged user and network namespaces. The model and engine must already be present in an approved local store. Start with a reviewed CPU build of `llama-cpp-python` and a small instruct-tuned GGUF with an embedded tokenizer. The worker uses one user message and greedy raw completion, so select a model that can respond to the plain commissioning prompts.

Build the supervisor using the offline steps above. Set `GART_FIXTURE_PYTHON` to the canonical executable belonging to the same reviewed Python installation as the CPU engine. Set `APPROVED_GGUF` and `APPROVED_LICENSE` to canonical absolute paths outside Git. Keep the identity output private.

```bash
node apps/local-studio/src/neural-cli.ts discover
node apps/local-studio/src/neural-cli.ts identity
/usr/bin/unshare --user --map-root-user --net -- /usr/bin/true
/usr/bin/setpriv --help
"$GART_FIXTURE_PYTHON" -I -B native/python/runtime/worker.py --llama-package
sha256sum "$GART_FIXTURE_PYTHON" "$GART_FIXTURE_SUPERVISOR" "$APPROVED_GGUF" "$APPROVED_LICENSE"
```

Record the reviewed package version and digest. Package identity includes Python source and native package files. Separately review the Python startup configuration and native system library dependencies as part of approving the host. Inventory reports candidates even when they cannot execute. MLX and PyTorch have no registered isolation and artifact profiles. Keep them unavailable until their platform enforcement and approved artifacts can be tested.

Create a user-owned mode-0600 JSON file outside Git and set `PRIVATE_GGUF_APPROVAL` to its canonical path. Review the [approval schema](src/neural.ts). Use the shape below and replace every placeholder with reviewed values. Digests are lowercase SHA-256 hex. Set the project scope and a short future expiry in Unix milliseconds. Size the memory envelope using the approved weights, tokenizer, runtime libraries, and KV cache. Leave headroom for rendering. The values below are example budgets.

```json
{
  "schema": "generatedart.cpu-gguf-approval/v1",
  "project": "local-commissioning",
  "expiresAtMs": 0,
  "hostDigest": "<host digest from identity>",
  "python": { "path": "<canonical Python>", "digest": "<Python digest>" },
  "supervisor": { "path": "<canonical supervisor>", "digest": "<supervisor digest>" },
  "workerSourceDigest": "<worker source digest from identity>",
  "runtimeVersion": "<package version>",
  "runtimeDigest": "<package digest>",
  "artifact": {
    "path": "<canonical GGUF>",
    "modelId": "<approved model ID>",
    "family": "<supported model family>",
    "revision": "<exact release revision>",
    "weightsDigest": "<GGUF digest>",
    "tokenizerDigest": "<same GGUF digest>",
    "quantization": "<reviewed precision>",
    "license": "<license identifier>",
    "licenseFile": "<canonical license evidence>",
    "licenseDigest": "<license evidence digest>",
    "purposes": ["local-inference"]
  },
  "routes": ["reasoning", "creative_code", "code"],
  "contextTokens": 512,
  "maxOutputTokens": 64,
  "memoryBytes": 2147483648,
  "renderHeadroomBytes": 536870912,
  "wallMs": 120000,
  "tokenizerFormat": "gguf-embedded",
  "decoding": "greedy-raw-text",
  "modalities": ["text"],
  "toolCalling": "unsupported"
}
```

The embedded tokenizer and weights are pinned by the same container digest. The doctor verifies the installed package, GGUF magic, and exact artifact bytes inside the Rust-supervised profile before it reports `PREFLIGHT_READY`. It performs no inference. The worker repeats verification and loads from the open descriptor.

```bash
node apps/local-studio/src/neural-cli.ts doctor "$PRIVATE_GGUF_APPROVAL"
node apps/local-studio/src/neural-cli.ts commission "$PRIVATE_GGUF_APPROVAL" --stream
node apps/local-studio/src/neural-cli.ts commission "$PRIVATE_GGUF_APPROVAL"
```

Commissioning runs plain text, creative code, and a repository question in that order. Each starts a fresh worker. A blocked request leaves later tasks `NOT_RUN`. The output binds the model, approval and runtime digests to each observed result and reports native token use, time to the first token, elapsed time and the supervisor's sampled peak worker RSS. The first-token measurement includes verification, model load, and prefill. Repeating the run samples startup with potentially warm host caches. Both runs reload the model.

Check that the plain text answers its prompt, have a reviewer inspect the JavaScript expression, and verify that the repository result reports `source_match` against its pinned Git object and cited line. A completed process alone does not qualify output quality. Generated output is returned as data. The CLI does not execute it.

If separately approved, set `toolCalling` to `palette-json` and run the optional structured request.

```bash
node apps/local-studio/src/neural-cli.ts run "$PRIVATE_GGUF_APPROVAL" palette
```

The gateway validates a proposal for exactly three hexadecimal RGB colors. The tool has no executor. Single tasks can also be run with `text`, `creative`, or `repository`.

Send SIGINT or SIGTERM to the CLI process during generation to close the supervisor input. The supervisor kills and reaps the worker before confirming stop. With `--stream`, stderr reports provisional chunks and stdout reports results after successful teardown and approval recheck. Discard provisional chunks after a cancelled or failed request. The supervisor uses a separate network namespace and rejects socket creation and separate child processes before Python starts. It keeps address-space, CPU, descriptor, and wall limits. The profile assumes trusted installed code and the worker can access files available to the invoking OS user.

Revoke access by removing the approval file. The gateway rechecks it before launch, during opt-in streaming, and before returning an observed result. An uncertain teardown retains the memory reservation. Separate CLI processes have independent brokers. Embedded callers can pass the shared render and inference broker. On a host that cannot enforce this profile, retain the refusal and the inventory as evidence. Run the synthetic regression control separately.
