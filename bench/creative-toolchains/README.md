# Isolated creative toolchain profiles

Issue [#257](https://github.com/GeneratedArt/model/issues/257). Inventory
reports `NOT_RUN` for every profile. An installed executable or a compiler
exit status is insufficient evidence of isolation or correct artistic output.

| Profile                                       | Current boundary                               | Required before broader execution                                                         |
| --------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| JavaScript fixture and Node engineering tests | Existing #17 pinned OCI profiles               | A measured qualifying Linux x64 host                                                      |
| Canvas browser fixture                        | Existing #23 built-in Chromium fixture profile | A measured qualifying Linux host and reviewed Chromium install                            |
| Python and py5                                | Unregistered                                   | Pinned interpreter and offline packages, including the py5/JVM closure                    |
| Rust and wgpu                                 | Unregistered                                   | Compiler, offline crate and build-script isolation, driver and adapter                    |
| Processing JVM and C++ openFrameworks         | Unregistered                                   | Offline compiler, runtime, libraries, language-specific build isolation                   |
| GLSL/WGSL, WebGL and WebGPU                   | Unregistered                                   | Shader compiler and host binding checks, separate GPU evidence for execution              |
| Blender headless, FFmpeg and Faust            | Unregistered                                   | Pinned native tool, plugin and codec policy, bounded offline files and no capture devices |

## Phases and evidence

1. **Admission** resolves the fixed profile. The host approves its exact job,
   immutable input digest, policy revision, executable and locked libraries.
   Where relevant, a separate environment record must bind fonts, locale,
   precision, OS image and driver. The selected profile supplies command
   arguments.
2. **Build** needs its own approved isolation. The two fixtures interpret fixed
   input directly and have no build step. Do not run external build scripts,
   imports, package installation or plugins as a preflight.
3. **Execution** goes through the runner or browser boundary. The harness
   captures bounded artifacts, verifies resource ceilings and waits for teardown
   before handing the result to the evaluator.
4. **Evaluation** checks the output outside the workload. Replay starts a second
   disposable job and repeats the evaluation against the same reference.
   The report distinguishes successful observations, incomplete attempts and
   unavailable isolation. The fixture content is synthetic.

## Reproduce

Run `node bench/creative-toolchains/src/cli.ts` for installation hints and live
boundary probes. It does not activate unsupported profiles. Run
`pnpm test bench/creative-toolchains packages/runner packages/artwork-sandbox`
for focused regressions.

On a #17-approved host, `nodeFixturePlan(runner)` supplies the exact inputs for
a reviewer to authorize. Pass a host policy context and current approval
provider to `qualifyNodeFixture`. It expects a 48×32 SVG with radius-four circles
at (8, 8), (24, 12) and (40, 16). It compares the bytes against a separately
authored reference. Each fresh run has a 3 s deadline, a 128 MiB memory cap,
16 PIDs and a 4 KiB SVG ceiling. A changed input or expired approval prevents
release. The report retains the artifact hashes, runtime identity and version,
wall time and kernel peak memory when available.

On a #23-approved host, call `qualifyBrowserFixture` with the live capability,
the independently reviewed launcher digest and a reference screenshot digest
approved for that environment. The built-in study draws a 48×48 orange square
on a dark blue background. Two runs must match the pinned PNG bytes and three
independently specified pixels. The encoded artifact cap is 8 MiB and the
evaluation bounds the raster to 1024×1024 before decoding. The existing
browser boundary caps time, memory, CPU, PID count and requests. Browser GPU,
arbitrary artist work and frame ceilings still require a separately qualified
VM. This study produces one Canvas 2D still per run.

To roll back, stop invoking the qualification consumers, cancel affected jobs
and check their cleanup receipts. Leave the inventories descriptive. The
[progress record](progress.md) identifies the qualifying host work still open.
