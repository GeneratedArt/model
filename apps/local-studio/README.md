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
