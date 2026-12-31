# Linux fixture supervisor

This standalone crate supervises one trusted, repository-authored Python fixture worker. It uses a fresh user and network namespace, a cleared environment, private stdin and stdout, a parent-death signal, a 256 MiB address-space cap, a two-second CPU limit, 32 open descriptors and a three-second wall watchdog. Rust performs no model inference and owns no public server.

```bash
bash native/contracts/v1/check-rust.sh
```

The studio pins the executable paths and digests before it launches the supervisor. The supervisor's exit status travels independently of the untrusted v1 frames. Status 0 means the child exited successfully. Status 70 means the profile refused before it spawned a child. Status 71 means a child exited unsuccessfully and was reaped. Status 72 means forced stop was followed by a successful reap. Any other status leaves teardown unconfirmed if the supervisor started.

The Linux profile isolates networking and bounds resources for trusted fixture code. The child can read files permitted to its original OS user, and the profile does not sandbox arbitrary code, immutable runtime dependencies or an engine that launches its own descendants. Use the [studio instructions](../../../apps/local-studio/README.md) to reproduce approved fixture runs.
