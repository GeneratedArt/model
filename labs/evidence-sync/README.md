# Evidence replication, simulated offline

Tests whether a private remote copy adds anything to the local evidence store. Owned by [#19](https://github.com/GeneratedArt/model/issues/19). The outcome is in [ADR 0003](../../docs/adr/0003-evidence-replication.md): **stay local, and keep a second copy in a local folder.**

**Nothing here connects to Cloudflare.** The object store, database and queue are in-memory stand-ins with no bindings, account or credential. No provider behaviour has been observed.

```bash
node labs/evidence-sync/src/cli.ts 200
```

The example replicates 200 synthetic receipts, restores them and counts the remote calls.

## How it works

1. `plan` chooses what may leave the machine. Records above the classification ceiling stay, along with every version of the same ID and the target of any withheld decision. Otherwise an old version could look current, or a revoked claim approved. Artifacts go only if a sent record names them and no withheld record does.
2. `push` writes bytes, then a metadata row, then a message. Any interruption leaves something the next run recognises.
3. `consume` checks the bytes against their digest and admits each blob at most once. A message it cannot satisfy becomes a dead letter.
4. `publish` writes a checkpoint once everything in it is admitted. The checkpoint lists every digest in log order and carries a proof made with a local key.
5. `restore` checks the proof and every byte, reapplies revocations and writes the record log last.

`copyToFolder` and `folderBackup` do the same with a plain folder and no remote. `restore` cannot tell them apart.

## Failures tested

| Failure                                             | Result                                                                        |
| --------------------------------------------------- | ----------------------------------------------------------------------------- |
| Interruption before or after any single remote call | The next run ends in the same checkpoint, with each blob admitted once        |
| Object stored, metadata failed                      | The object is found, checked and finished                                     |
| Duplicate messages                                  | One admission                                                                 |
| Queue lost                                          | Pending rows are sent again                                                   |
| Damaged upload                                      | Dead letter, no checkpoint, repaired by the next push                         |
| Damage after admission                              | Restore fails and lists the digests. `push` with `verify` repairs them        |
| Credential expired or read-only                     | Stops, then continues with a valid one                                        |
| Two writers                                         | One checkpoint. The other writer gets `checkpoint_conflict`                   |
| Forged, edited or unknown checkpoint                | Refused                                                                       |
| Restore interrupted                                 | No record log. Running it again continues                                     |
| Artifact withdrawn during a push                    | Never admitted again. The next push with the withdrawal list removes any copy |

## Counterexample

An authentic backup can still be wrong. If whoever controls the remote drops the newest checkpoint, the older one has valid digests and a valid proof, and restoring it **revives a claim that was revoked since**. The test named `COUNTEREXAMPLE` shows this.

Two things prevent it, and both must be kept outside the backup: the head returned by `publish`, and the current revocation list. Without them `restore` still works, but its result lists `freshness` and `later_revocations` as unknown. Do not use such a store for decisions.

## Limits

- Calls are synchronous. Races are tested by running a second writer inside a call, not with real concurrency.
- An unacknowledged message is redelivered at once. Real queues add delay and batching.
- The proof uses a shared-key HMAC. Key storage and rotation are not designed.
- Bytes are not encrypted before upload. Whoever runs the remote could read them.
- An artifact that a record names but the local store lacks is not reported.
- Withdrawal deletes the live object only. Provider backups and database history are not modelled.

## Rollback

Nothing else imports this package. Delete the directory and its ownership row.
