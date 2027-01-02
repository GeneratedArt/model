# Artwork admission and browser isolation

Issue [#23](https://github.com/GeneratedArt/model/issues/23). This is a separate boundary from the [engineering runner](../runner). **Artist bundles cannot run here.** They need a virtual machine and no such backend exists, so the answer is always a refusal. The browser harness runs built-in inert fixtures only.

```bash
node packages/artwork-sandbox/src/cli.ts
GART_REQUIRE_RUNNER=1 pnpm test packages/artwork-sandbox
```

The first command prints what this host can isolate and exits with 3 if it is blocked. Without `GART_REQUIRE_RUNNER=1` the browser tests are **skipped** on a host that cannot isolate them.

## Intake

`admit()` reads the archive in memory. It never executes, renders or unpacks it to disk.

| State         | Meaning                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `rejected`    | Bytes, digests, asset map or permission are wrong                                                        |
| `quarantined` | A person must decide: undeclared file, unknown type, unreviewed library, remote reference, listed API... |
| `preview`     | May be offered to an isolated preview. It does not mean safe                                             |

A library is accepted by the digest of reviewed bytes, in `dependencies.json`. The list is empty because nobody has reviewed one yet. The product template checks file name prefixes instead. SVG and WebAssembly files always go to quarantine.

The script scan is a heuristic. It finds honest mistakes, and determined code can avoid it. The browser boundary is the control.

## Browser boundary

| Property       | Enforcement                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| Network        | A network namespace with no working interface. Files are answered over the debugging pipe                       |
| Origin         | Reserved `artwork.invalid` and `host.invalid`, opaque sandbox origin, separate process                          |
| Direct capture | The `sandbox` rule is also in the response header, because a capture page has no parent iframe                  |
| Process        | Own namespaces, uid 65534, no capabilities, `no_new_privs`. Chromium's own sandbox stays on and is checked live |
| Storage        | Profile on a private `tmpfs`. `/home`, `/root` and `/run` are hidden                                            |
| Limits         | cgroup memory, CPU and process count. Wall time, requests, report size and image size                           |
| End            | Killed from outside, then the harness counts survivors and removes the cgroups                                  |

`probeSandbox()` runs a canary in both modes and requires every check to pass. A positive control runs the same canary without the policy and gets through, which shows that the checks can fail.

## Interfaces for other packages

- `AdmissionRegister` for intake. It keeps the host's own receipts, because a receipt from a caller could be forged. The register is in memory only. Rights are read again from the #7 ledger at each use. The asset map comes from #21.
- `requestArtworkPreview()` is the only entry for real bundles.
- `ARTWORK_HEADERS`, `HOST_PAGE` and `auditEmbedding()` describe and compare embedding policies.

`auditEmbedding()` reports eight differences between this policy and the product's embedding at `363e142f`. They are differences from a stricter policy, not proven vulnerabilities.

## Limits

- Everything observed here is synthetic. It says nothing about how a real artwork behaves.
- The network namespace does not cover vsock. Chromium filters its own renderers, but nothing filters the browser process.
- A container shares the host kernel. A VM backend, its GPU isolation and its review are still to do.
- The positive control does not cover popups, geolocation, camera, WebGL, WebGPU, parent access or service workers. Those are denied for other reasons too, so they are weaker evidence. Checks that need a parent page run in the embedded mode only.
- Frame count is not limited. CPU share and wall time bound the work instead.
- The harness needs Linux, root to build the namespaces, cgroup v1 controllers and Chromium. Cgroup v2 reports as blocked.
- The Chromium build comes from the host. Its version is recorded and not pinned.

The built-in fixture executor accepts only the live immutable capability from
this process's `probeSandbox`. Deserialized receipts and caller-supplied VM
claims cannot establish isolation. With no VM, the request path for artwork
still ends in refusal.

## Admission and fixture identity

Scanner version 2 rejects malformed or oversized asset maps before ZIP
expansion. Reviewed dependency digests apply to declared JavaScript or JavaScript
under the designated vendor directory. The HTML entry remains subject to ordinary
intake checks. A preview request still needs the in-process admission record and
current rights.

The fixture probe measures the configured Chromium launcher and checks it before
and after every fixture. `verifiesFixture` checks that the result originated
from this process and that its receipt and captured bytes are intact. The launcher
measurement covers that file. Wrappers, the Chromium installation, fonts, OS
image and driver require separate operator review. Kernel memory peak, when
available, belongs to the disposable browser's cgroup.

Run `pnpm test packages/artwork-sandbox`. On the dedicated qualifying host use
`GART_REQUIRE_RUNNER=1 pnpm test packages/artwork-sandbox` to fail the gate when
the browser boundary is absent. Roll back by disabling fixture qualification
and retiring its capability. The operator should cancel in-flight fixtures and
verify the cgroups were removed before reprobe. Real bundles still require a
disposable credential-free VM and an independent external check of launch,
egress, file exposure, resource limits and cleanup.

## Browser cgroups and qualification

The built-in Chromium fixture launcher can use cgroup v1 or a delegated cgroup v2 parent. For v2, the operator may supply `GART_BROWSER_CGROUP_PARENT` under `/sys/fs/cgroup`. The parent needs CPU, memory and PID controllers enabled. The launcher checks readback of memory, zero swap, CPU and PID caps and requires `cgroup.kill` for teardown. It also checks live namespace, UID and renderer observations for every rendered result and hides common workspace and user mounts. Failed isolation or cleanup withholds the screenshot.

Use `node packages/artwork-sandbox/src/cli.ts probe` to check the built-in fixture boundary. Real artwork still requires a separately approved disposable VM, and WebGL and WebGPU require independently enforced device and workload budgets in that VM. The container fixture lane disables GPU APIs and software rasterization. A container fixture receipt cannot qualify any of those VM workloads.

Disable the launcher by withholding access to its controlled cgroup parent, revoke any surrounding job authority, and confirm the fixture cgroups and processes have been removed.
