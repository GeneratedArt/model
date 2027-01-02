# Runtime qualification matrix

Issue #181. Freeze required profiles and attempt slots before CI. Supply exact
head, tree, toolchain, fixture, platform, capability and cohort identity to
`assessProfile`, together with receipt digests from the independent collector.
Nested IDs are exact. A portable workspace pass cannot fill a container,
browser VM, native or GPU slot. An earlier failing attempt remains visible
after a successful retry. Fixture, observed, skipped, missing and unsupported
results remain distinct.

Native/VM/GPU and read-only provider lanes require additional independently
measured receipts. Python and Rust statuses belong to the offline profile.
The default CI workflow and its required checks stay in place. A dedicated
lane can enforce `GART_REQUIRE_RUNNER=1` after the #2 owner reviews a separate
workflow proposal. Keep credentialed runs out of public/fork CI.

Run `pnpm test evaluation/qualification-matrix`. Removing the profile consumer
leaves the existing portable CI and underlying checks available.

`fromCapturedTap` reuses the repository receipt parser and maps stable nested
assertion IDs from the frozen profile. `mapChecks` accepts redacted,
normalized per-case observations from a trusted native collector. A skipped
or absent test cannot be inferred from a green overall exit. Store original
test reports and exit status under their independently captured digest.

`assessRuntimePortfolio` lists all seven lanes for one model, runtime, toolchain and exact tree.
An omitted lane appears as missing. A duplicated lane or mixed revision is refused. When mapping
a capture, allocate distinct assertion IDs to each check so one observation cannot satisfy two
required gates. Re-run the affected profile after changing a dependency or runtime.
