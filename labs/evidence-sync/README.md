# Evidence replication, simulated offline

Tests whether a private remote copy adds anything to the local evidence store. Owned by [#19](https://github.com/GeneratedArt/model/issues/19). The outcome is in [ADR 0003](../../docs/adr/0003-evidence-replication.md): **stay local, and keep a second copy in a local folder.**

**Nothing here connects to Cloudflare.** The object store, database and queue are in-memory stand-ins with no bindings, account or credential. No provider behaviour has been observed.

```bash
node labs/evidence-sync/src/cli.ts 200
```

The example replicates 200 synthetic receipts, restores them and counts the remote calls.

## How it works

1. `plan` chooses what may leave the machine. Records above the classification ceiling stay, along with every version of the same ID, the target of any withheld decision, every record that refers to one that stays, and any claim whose source is not in the store. Otherwise an old version could look current, a revoked claim approved, or a private record be named in a public one. Artifacts go only if a sent record names them and no withheld record does.
2. `push` writes bytes, then a metadata row, then a message. Any interruption leaves something the next run recognises.
3. `consume` checks the bytes against their digest and admits each blob at most once. A message it cannot satisfy becomes a dead letter.
4. `publish` writes a checkpoint once everything in it is admitted. The checkpoint lists every digest in log order and carries a proof made with a local key. A writer must have every record of the last checkpoint, in the same order, and each version of an ID must be newer than the one before it, so nobody can undo a revocation they never saw or have lost. Withholding a record that was sent before also needs the last checkpoint head.
5. `restore` checks the proof and every byte, reapplies revocations and writes the record log last.

`copyToFolder` and `folderBackup` do the same with a plain folder and no remote. `restore` cannot tell them apart.

## Failures tested

| Failure                                             | Result                                                                                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interruption before or after any single remote call | The next run ends in the same checkpoint, with each blob admitted once                                                                                              |
| Object stored, metadata failed                      | The object is found, checked and finished                                                                                                                           |
| Duplicate messages                                  | One admission                                                                                                                                                       |
| Queue lost                                          | Pending rows are sent again                                                                                                                                         |
| Damaged upload                                      | Dead letter, no checkpoint, repaired by the next push                                                                                                               |
| Damage after admission                              | Restore fails and lists the digests. `push` with `verify` repairs them                                                                                              |
| Credential expired or read-only                     | Stops, then continues with a valid one                                                                                                                              |
| Two writers                                         | One checkpoint. The other writer gets `checkpoint_conflict`                                                                                                         |
| Forged, edited or unknown checkpoint                | Refused                                                                                                                                                             |
| Writer without the latest records                   | `checkpoint_conflict`, even if it writes later                                                                                                                      |
| Checkpoint damaged, lost or rolled back             | Refused until `rebuild` declares the local store right                                                                                                              |
| Artifact lost from the local store                  | `missing_locally`, instead of dropping it from the backup                                                                                                           |
| Withdrawal cut short before the next checkpoint     | Still restores, and lists the artifact under `withdrawnSince`                                                                                                       |
| Record digest on the withdrawal list                | `not_an_artifact`, because only a revocation withdraws a record                                                                                                     |
| Restore into a directory that holds something else  | `target_not_empty`                                                                                                                                                  |
| Restore interrupted                                 | No record log. Running it again continues. If a newer checkpoint dropped an artifact that was already copied, it is `target_not_empty`: start in an empty directory |
| Artifact withdrawn during a push                    | Never admitted again. The next push with the withdrawal list removes any copy                                                                                       |

## Counterexample

An authentic backup can still be wrong. If whoever controls the remote drops the newest checkpoint, the older one has valid digests and a valid proof, and restoring it **revives a claim that was revoked since**. The test named `COUNTEREXAMPLE` shows this.

Two things prevent it, and both must be kept outside the backup: the head returned by `publish`, and the current revocation list. Without them `restore` still works, but its result lists `freshness` and `later_revocations` as unknown. Do not use such a store for decisions.

## Limits

- Calls are synchronous. Races are tested by running a second writer inside a call, not with real concurrency.
- An unacknowledged message is redelivered at once. Real queues add delay and batching.
- The proof uses a shared-key HMAC. Key storage and rotation are not designed.
- Bytes are not encrypted before upload. Whoever runs the remote could read them.
- An artifact that a record names but the local store never had is not reported.
- A sent record can still name the digest of a withheld artifact.
- Restricting a record later keeps it out of the next checkpoint. Copies already sent stay where they are, and record blobs have no removal at all.
- `activeClaims` compares the names in records. It cannot tell whether a decision was really made by the principal it names.
- Only claims are held back for a missing source. A receipt or decision that names something the store lacks is sent.
- `rebuild` skips the checks that protect against a stale writer. Use it only on the machine that holds the full store.
- A folder rebuilt from an unreadable checkpoint no longer knows earlier withdrawals. Pass the full list.
- Withdrawal deletes the live object only. Provider backups and database history are not modelled.

## Rollback

Nothing else imports this package. Delete the directory and its ownership row.

## Restore for serving

`restoreTrusted` requires a separately trusted backup head, current revocation evidence and
a live guard. It checks the guard before staging and before publishing the local record log.
If authority changes, the record log stays unpublished. Retry with current evidence or use a
fresh directory if leftover objects are no longer covered. The existing offline restore path
remains available to reproduce the counterexample above.

For serving, use `restoreTrusted` with the independently retained checkpoint, current revocation
list and publication guard. Project the restored log through `verifiedActiveClaims` for the
requested project, purpose and time. Its host supplies current withdrawals, approves each
record's exact digest and checks authority again before releasing the result. Decisions must cite
the claim's pinned sources and name the actual author. Claim and source lineage is checked
throughout, so loss of an upstream approval or source withholds downstream knowledge.

`activeClaims` remains a simulation utility for comparing backup contents. The trusted read path
requires an independently maintained authorization and revocation source. The offline exercise
keeps ADR 0003's local-only decision in force.
