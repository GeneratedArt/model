# Sandbox qualification progress

Reviewed main at `a0a86acc14d7088ae4c3977f05b227b8fbe7c6a4` and the preceding
sandbox work in [PR #294](https://github.com/GeneratedArt/model/pull/294). This
branch changes only the four issue-owned components. The PR records the tested
head, test counts and evidence links.

| Issue                                                    | Changes and checks                                                                                                                                         | Remaining work                                                                                                                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#4](https://github.com/GeneratedArt/model/issues/4)     | Exact-material approval with project, scope, digest and expiry denials. Verify with `pnpm test security/policy`.                                           | Independent review at the PR head.                                                                                                                                     |
| [#17](https://github.com/GeneratedArt/model/issues/17)   | Current approval reads, staged input and pinned closure checks, bounded file reads and kernel limit readback. Verify with `pnpm test packages/runner`.     | Linux x64 with the #17 runtime, writable cgroups and approved Node. Observe withdrawal, teardown and repeat execution.                                                 |
| [#23](https://github.com/GeneratedArt/model/issues/23)   | Closed admission metadata, a narrowed dependency review exception, and observed fixture origin. Verify with `pnpm test packages/artwork-sandbox`.          | Qualifying Chromium fixture host. A separately reviewed VM, artifact channel, frame caps and GPU isolation are needed for artist execution.                            |
| [#257](https://github.com/GeneratedArt/model/issues/257) | Extended target inventory, bounded independent SVG and PNG checks, and clean fixture replay procedures. Verify with `pnpm test bench/creative-toolchains`. | Observe both profiles at the exact head, including duration, peak memory and repeat output. Other language and GPU profiles need approved build and launch boundaries. |

The authoring host ran as UID 1000 on Linux x64 with read-only cgroup v2.
`runc`, `/dev/kvm` and `/dev/dri` were unavailable. Inventory reported the
runner as blocked on `runtimePresent` and the browser as blocked on
`namespaceSetup`. This host did not produce sandboxed artifact digests or
runtime peak memory. The GeneratedArt Drive folder was unavailable in the
connected workspace.

## OS and CPU lane follow-up

Base `317ae0fb701d434f0772140c1d48c621409805da` includes the earlier #322 approval bindings. The follow-up adds operator-sealed profiles to #17, extends #4 approval checks across launch, running work and artifact release, and adds a cgroup v2 browser fixture path to #23. #257 adds the Python SVG replay and a fixed kernel canary.

A trusted local diagnostic observed real Linux namespace, mount, scratch and process controls. The cloud agent lacks runner-level privileges and a writable, delegated cgroup with memory, CPU and PID controls. The browser fixture runner remains blocked and no KVM or graphics device is present. Python, Rust, JavaScript, shader, media and browser workload receipts remain unobserved, as do peak memory and replay artifacts from those profiles. GitHub CI and independent review apply to a pinned feature revision. Keep all four issues open through those gates.
