# Linux inference supervisor

This crate supervises one trusted Python fixture or an approved CPU GGUF worker. The fixture uses a fresh user and network namespace, a cleared environment, private stdin and stdout, a parent-death signal, a 256 MiB address-space cap, a two-second CPU limit, 32 open descriptors and a three-second wall watchdog. Rust performs no model inference and owns no public server.

```bash
bash native/contracts/v1/check-rust.sh
cargo test --offline --locked --manifest-path native/rust/inference-supervisor/Cargo.toml -- --ignored
```

The second command exercises the kernel filter on Linux x64 with a recent `setpriv` and system Python. The fixture keeps its original namespace profile. The x64 neural profile installs the filter before Python starts. The filter denies new sockets, separate child processes and selected alternative kernel dispatch and descriptor acquisition calls. It permits native threads. Neural runs use an approved address-space, CPU and wall budget. The supervisor disables core dumps.

The studio pins the executable paths and digests before launch. The child writes worker frames to stdout. The supervisor suppresses worker stderr and reports wall time, sampled worker peak RSS, and exit status on its own stderr. Short runs can have no RSS sample. Exit 0 means the child exited successfully. Exit 70 means the profile refused before it spawned a child. Exit 71 means a child exited unsuccessfully and was reaped. Exit 72 means forced stop was followed by a successful reap. Any other status leaves teardown unconfirmed if the supervisor started. EOF or an extra request on stdin stops a live inference worker.

The Linux profiles are intended for trusted installed code. The invoking user's file access and approved host libraries remain available to the worker. Use the [studio instructions](../../../apps/local-studio/README.md) to reproduce approved runs.
