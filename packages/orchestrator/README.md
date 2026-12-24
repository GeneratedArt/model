# Local orchestrator

Owned by [#16](https://github.com/GeneratedArt/model/issues/16). Schedules local work from `Task` records, gives each worker its own worktree, and adds a patch to a local branch only after independent approval. It cannot push, deploy or reach a network.

```ts
const orchestrator = await Orchestrator.open(options);
await orchestrator.addTasks(tasks);
await dispatch(orchestrator, { principals, workers, heartbeatMs: 10_000, signal });
```

## A writer task

| State       | Moves on when                                                                                |
| ----------- | -------------------------------------------------------------------------------------------- |
| `pending`   | Dependencies are done, gates are open, and no live writer holds an overlapping path          |
| `leased`    | The worker submits. Expiry or failure returns it to `pending` until `maxAttempts` is reached |
| `in_review` | A verifier or owner who never worked on the task decides on the exact patch digest           |
| `approved`  | An owner promotes the same digest, and verification passes on the combined tree              |
| `done`      | The local branch has moved                                                                   |

`failed`, `blocked` and `cancelled` are final. A task that depends on one of them stays `pending`, and `status()` names what it waits for.

## Guarantees

- **One writer per path.** Scopes are exact files or directories. They are compared without case, because some file systems treat `A` and `a` as one file.
- **Fenced leases.** Every lease has a higher epoch than the last. A worker whose lease ended cannot renew, submit or overwrite. Its draft is kept in quarantine.
- **The patch is computed here.** It is read from the worktree with a private Git index. The worker's report and the worktree's own Git state are not used. Ignored files are included. Links, submodules and anything outside the scope end the task.
- **Approvals bind one submission.** A new diff, a new base, a commit in the task's scope, a revocation or an expiry each invalidate an approval. Identical work submitted again needs a new decision.
- **Compare and swap.** The branch moves only from the commit that was verified. If someone else moved it, the patch goes back to the queue.
- **Recoverable.** State is one SQLite file. `open` finishes or drops an interrupted integration, expires old leases and quarantines orphaned worktrees.

Staleness and a stopped session are not charged as failed attempts. Everything else that ends a lease early is.

## Interfaces

- **Workers (#17).** `(job) => Promise<{ outcome, reasonCode, checks }>`, where `job` holds the task, attempt, lease epoch, worktree, base revision and an abort signal. The orchestrator seals the receipt. A runner without isolation returns `blocked`.
- **Verifier.** `(worktree, task, revision) => Promise<{ outcome, checks }>`. It runs after the commit is built, so files it writes cannot enter the result.
- **Profiles.** Supplied as configuration, mapping a profile to a role. No specialist profiles ship here yet.
- **Records.** `exportRecords()` returns every task, receipt and decision for the evidence log.

## Limits

- A worktree is not a sandbox. A worker can write elsewhere on the machine unless its runner prevents that, which is #17.
- Principals are names in configuration. The caller must establish who produced a decision before passing it in.
- One coordinator process at a time. After a crash, its leases block their paths until they expire.
- A cancelled worker that ignores its signal keeps running. Its output is discarded, not stopped.
- `allowedTools`, `maxTokens` and `maxCostMicros` are passed to the worker, not enforced here. The gateway and budget packages enforce the latter two.
