# Disposable runner

Issue [#17](https://github.com/GeneratedArt/model/issues/17). Runs approved engineering checks in a new `runc` container and returns verified artifacts and a receipt. If the host cannot prove each isolation property, it returns `BLOCKED`. It never falls back to an ordinary process.

```bash
node packages/runner/src/cli.ts probe
GART_RUNNER_NODE=/path/to/node-22.24.0 GART_REQUIRE_RUNNER=1 pnpm test packages/runner
```

`GART_RUNNER_NODE` must be the official Node 22.24.0 linux-x64 binary. Its digest is pinned in `profiles.json`. Another build is refused, and the container tests are then **skipped**, while `pnpm test` still exits 0. Set `GART_REQUIRE_RUNNER=1` where a skip must fail.

## What a job gets

| Property     | Enforcement                                                                                                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity     | User namespace, no capabilities, `no_new_privs`, seccomp deny list                                                                                                                                       |
| Input        | Copied, digested and mounted read-only                                                                                                                                                                   |
| Writes       | `tmpfs` scratch and output only, both size-limited                                                                                                                                                       |
| Network      | New network namespace with no interface configured. There is no option to open it. Only Unix, IP and netlink sockets can be created, so no vsock                                                         |
| Host access  | No host sockets, home directory, environment or credentials                                                                                                                                              |
| Limits       | CPU, memory and swap, process count, wall time, captured output                                                                                                                                          |
| Cancellation | The whole container is killed and the runner counts survivors                                                                                                                                            |
| Artifacts    | Declared paths only. All of them together stay within the output limit. Links are refused                                                                                                                |
| Cleanup      | Container, mounts, cgroups and state are removed. A separate watchdog removes the container if the runner dies or hangs. The job stops if the watchdog dies. A leftover makes the receipt `clean: false` |

The probe starts a canary in the same configuration and exercises each property. Reading a configuration file is not proof, so a declared but ineffective limit reports as `BLOCKED`. The system call check needs `/usr/bin/perl` on the host and tries 12 of the denied calls.

Every job goes through the [#4](../../security/policy) policy. The runner fills in the isolation level that it measured.

## Running tests for a reviewer

`testExecutor` runs a list of test files and returns what a reporter wrote about them. It has the shape of the `Executor` that [#18](https://github.com/GeneratedArt/model/issues/18) defines. A job that used up a limit is `timeout`. Every other job without evidence is `blocked`, and so is a run in which a requested file ran no tests, left early or gave no result or `node --test` was stopped.

- Tests start in `/input/work`, which is read-only. They can write to `$TMPDIR`.
- Another subject directory is at `$GART_SUBJECT`. Links in either directory block the run.
- The tests and the reporter share one container and one user. Hostile code under test can therefore forge its own report. The container protects the host and other jobs, not the truth of the result.

## What it does not claim

- A container shares the host kernel. The level is `container` and never `vm`. Issue #17 asks for a VM "or equivalent": a person must decide whether this container qualifies.
- Untrusted artwork needs `vm`, so this runner refuses it.
- Seccomp uses a deny list, which is weaker than an allow list.
- Shared libraries come from the host. Their digests are recorded, not pinned.
- If the runner is killed, its job directory and `tmpfs` stay until the next runner starts on the same state directory. The container does not.
- The input directory itself may not be a link, but the directories above it are trusted. Someone who can swap one of them during the copy can choose another input. The receipt then carries the digest of what was really copied.
- Test files with a pattern character in the name, such as `[slug].test.js` or `@x/a.test.js`, are refused, because `node --test` would expand them.
- Disk throughput is not limited.
- It needs Linux on x64, root on the host to build the container, and `runc`.

`Runner.verifies` binds a completed receipt to this instance's recorded
digest and captured bytes. A copied, forged, or modified result cannot be
used by the test adapter. This verifies origin and transport integrity.
The independent oracle still needs a trust boundary outside the program
under test. Forward the lease's abort signal in `TestRunSpec` to cancel
through the runner.

## Jobs approved for their exact input

`Runner.runBound` checks the current host approval before admission, before
launch (using the staged input digest), and after teardown before releasing
artifacts. `Runner.identity` describes the policy and measured Node executable
and shared library closure the operator can approve. The runner checks that
closure at launch and again before publication. Keep the executable, libraries
and host image on trusted storage during the job. The deadline and resource
limits still apply if the approval service becomes unavailable. Forward a lease
abort signal for immediate teardown on revocation.

Each completed receipt carries the observed CPU, memory, swap and PID ceilings
from the job's cgroups. Memory readback uses the kernel's page-rounded cap.
Missing or different limits withhold artifacts. Peak
memory is reported when the kernel exposes a counter. A readback mismatch or
missing approval invalidates output even if the program exits successfully.
Existing callers of `Runner.run` continue to use the original policy-based
interface.

Reproduce with `pnpm test packages/runner`. The bound job regression withdraws
approval after a benign file has been produced and verifies that the file
stays private. It then verifies a new job on the same host. Run
`GART_REQUIRE_RUNNER=1 pnpm test packages/runner` on a dedicated Linux x64 host
with the pinned Node, `runc`, namespaces and writable cgroups to require the
real boundary. To roll back a failed qualification, stop supplying approvals,
cancel outstanding jobs and retain only the redacted refusal and cleanup receipts.

## Approved CPU toolchains

The existing OCI boundary now runs the following fixed command profiles. Each added profile requires a current bound approval, including the native kernel launch after a separate build.

| Profile            | Fixed input entry | Output                                 |
| ------------------ | ----------------- | -------------------------------------- |
| `python-script`    | `main.py`         | Declared files written under `/output` |
| `rust-build`       | `main.rs`         | `kernel`                               |
| `rust-kernel`      | `kernel`          | Declared files written under `/output` |
| `shader-validator` | `main.frag`       | `shader.spv`                           |
| `media-offline`    | `input.wav`       | `audio.wav`                            |

Supply operator-reviewed `runtimeBundles` when creating the runner. Each key is the profile ID. Its value has an absolute `directory` and an independently approved `digest`. Assemble the minimal offline closure with the profile executable under `toolchain/bin`, its support files under `toolchain` and any necessary loader files at their exact container paths under `lib`, `lib64`, `usr/lib` or `usr/lib64`. For example, the Rust compiler closure needs the pinned compiler, sysroot, and linker and its dependencies. The media profile accepts WAV input and produces at most 30 seconds of mono PCM16 at 16 kHz. Device paths and caller-supplied FFmpeg options are outside the profile.

Inspect the assembled bundle on the operator's host with `node packages/runner/src/cli.ts inspect-bundle /private/runtime`. The current toolchain identity combines the approved bytes with the fixed profile and OCI envelope. `Runner.identityFor(profileId)` supplies that identity for review. The runtime snapshot rejects links, special files, and substituted dependency bytes. It binds only the installed closure, supports up to 512 MiB and 12,000 entries, stays in the private job directory, and is destroyed with the job. The Node canary toolchain remains separately required to establish the common boundary.

Pass an independently supplied current approval to `runBound`. Bind the exact job request, staged input digest, policy and the relevant `identityFor` result. Default resources are part of the profile identity, and requested reductions are part of the job digest. The runner polls approval and policy while the job runs and rechecks them before release. Artifact bytes from a revoked job stay private. Opt into `requireBoundApproval` for hosts that hand legacy Node profiles to a proposal. For a delegated engineering test executor, supply its `currentApproval` adapter so the host can match the assembled inputs and job exactly.

For a positive smoke test start with the authored Python fixture in `bench/creative-toolchains`. The expected outcome is two independently verified SVG outputs containing the same three circles as the Node fixture. If a Python dependency changes or the approval digest differs, the request returns a refusal with no artifact. Rust execution requires a fresh approval for the captured kernel and its separate runtime closure. Roll back by revoking approvals, cancelling in-flight jobs, and removing the runtime pins after teardown.

The container continues to require a qualified Linux x64 host with runc, root runner setup, namespaces and enforceable cgroups. `node packages/runner/src/cli.ts probe` reports these prerequisites before candidate input is read. Keep runtime setup and execution on a dedicated operator-approved host.
