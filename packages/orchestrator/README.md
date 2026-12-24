# Local orchestrator

Owned by [#16](https://github.com/GeneratedArt/model/issues/16). Schedules local work from `Task` records, gives each worker its own worktree, and adds a patch to a local branch only after independent approval. It cannot push, deploy or reach a network.

```ts
const orchestrator = await Orchestrator.open({ ...options, authorize });
await orchestrator.addTasks(tasks);
await dispatch(orchestrator, { principals, workers, heartbeatMs: 10_000, signal });
```

## A writer task

| State       | Moves on when                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `pending`   | Dependencies are done, gates are open, and no live writer holds an overlapping path                     |
| `leased`    | The worker submits. Expiry or failure returns it to `pending` until `maxAttempts` is reached            |
| `in_review` | A verifier or owner who never worked on the task decides on the exact patch digest                      |
| `approved`  | An owner other than the reviewer promotes the same digest, and verification passes on the combined tree |
| `done`      | The local branch has moved                                                                              |

`failed`, `blocked` and `cancelled` are final. A task that depends on one of them stays `pending`, and `status()` names what it waits for.

## Guarantees

- **Denied by default.** `authorize` is asked before a lease, at each renewal and at submission, for each path in a writer's scope and each changed file, for each path of a review and a promotion, and before a gate is opened or a foreign commit adopted. Without one, all of these fail. It can only refuse more than the rules below. It is asked again after verification, so a halt in between counts. A refusal ends running work without a charge and the task stays `pending`. Closing a gate and revoking an approval need no permission, so they work during a halt.
- **One project.** Tasks and decisions of any other project or repository are refused.
- **One writer per path.** Scopes are exact files or directories, and a path one writer uses as a file cannot be a directory for another. They are compared without case, because some file systems treat `A` and `a` as one file.
- **Fenced leases.** Every lease has a higher epoch than the last. A worker whose lease ended cannot renew, submit or overwrite. Its draft is kept in quarantine.
- **The patch is computed here.** It is read byte for byte through a Git directory only the coordinator uses, so no setting, filter, hook or replaced object from a worktree or the clone takes effect. The worker's report and the worktree's own Git state are not used. Ignored files are included. Links, submodules, nested repositories and anything outside the scope end the task.
- **Approvals bind one submission.** A new submission, a commit in the task's scope, a revocation or an expiry each invalidate an approval. A closed gate stops it from being used. A commit elsewhere does not. The patch then lands on a base the reviewer did not see, which is why verification runs on the combined tree. Identical work submitted again needs a new decision. If two tasks have the same patch, an approval or promotion of either must link the receipt of that task's own submission, unless it is older than the other submission. This holds after the other task is cancelled. A rejection or revocation needs no link.
- **Verified and recorded.** At least one required check must pass on the combined tree. Every verification leaves a receipt. A verifier that throws or takes longer than `verifyMs` (30 minutes by default) says nothing about the patch, so the approval and the promotion stay usable.
- **Only reviewed commits.** If someone else moved the branch, no lease is granted and nothing is integrated until an owner approves `branchDigest` for that exact revision through `adopt`. Until then `branch_moved` is raised. Each approval works once, and not if the owner decided on a newer head since. If the adopted revision lacks commits that landed here, their tasks stay `done`.
- **Gates can close.** An owner's later revocation or rejection, or an expiry, closes a gate. Running work is then not renewed and its result is not accepted, without a charge.
- **Compare and swap.** The branch moves only from the commit that was verified. If it moved, the promotion stays usable. Between recording an integration and settling it, cancelling, revoking and closing a gate of that task are refused with `integrating`. If Git failed in between, call `recover` and try again.
- **Recoverable.** State is one SQLite file. `open` finishes or drops an interrupted integration, expires old leases and quarantines orphaned worktrees.

Staleness, a policy refusal and a stopped session are not charged as failed attempts. Everything else that ends a lease early is.

## Interfaces

- **Policy (#4).** `(query) => { allow, reason }`. The query holds the action, one resource, the principal, project, classification, purpose, policy version, lease epoch and decided digest. Whatever else a policy needs, such as a halt switch, it holds itself.
- **Workers (#17).** `(job) => Promise<{ outcome, reasonCode, checks }>`, where `job` holds the task, attempt, lease epoch, worktree, base revision and an abort signal. The orchestrator seals the receipt. A runner without isolation returns `blocked`.
- **Verifier.** `(worktree, task, revision, signal) => Promise<{ outcome, checks }>`. It runs after the commit is built, so files it writes cannot enter the result. It must not wait for `integrate`, `adopt` or `recover`, which wait for it.
- **Profiles.** Supplied as configuration, mapping a profile to a role. No specialist profiles ship here yet.
- **Records.** `exportRecords()` returns every task, receipt and decision for the evidence log.

## Limits

- A worktree is not a sandbox. A worker can write elsewhere on the machine unless its runner prevents that, which is #17.
- The first `open` accepts the branch as it finds it.
- State written by another version of the tables is refused with `unsupported_state`. There is no migration yet.
- A refusal by policy is never charged. If policy always refuses a file inside a task's scope, each new run repeats the work.
- **Do not run untrusted workers before #17.** Each worktree names the clone it borrows objects from, and a worker with the same user account can write there. A moved branch stops work until an owner adopts it, but nothing prevents the write.
- The evidence a decision links to is not looked up here. Policy or the caller must check it.
- Principals are names in configuration. The caller must establish who produced a decision before passing it in.
- One coordinator per directory, enforced by a lock that ends with the process. After a crash, its leases block their paths until they expire.
- Files are checked out as stored. A repository that relies on `eol=crlf` or Git LFS sees the stored form.
- Setting the clock back can make an unused decision look newer than identical work submitted again.
- A cancelled worker, or a verifier that ran out of time, keeps running if it ignores its signal. Its output is discarded, not stopped.
- `allowedTools`, `maxTokens` and `maxCostMicros` are passed to the worker, not enforced here. The gateway and budget packages enforce the latter two.
