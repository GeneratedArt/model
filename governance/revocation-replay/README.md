# Private withdrawal replay

Issue [#204](https://github.com/GeneratedArt/model/issues/204). Keep a per-project `Journal`
and a trusted `Checkpoint` outside disposable indexes and their backups. Each event binds the
project, sequence number, subject, revision, purpose, scope, decision and effective time. Grants
can expire. A further grant after withdrawal uses a new decision ID. Old handles remain stale.
The journal contains no source bytes.

Initialize both stores once. Use `appendWitnessed` to append and advance the trusted checkpoint.
If interrupted between the two writes, reads report unavailable. The same delivery finishes the
checkpoint once its exact predecessor and event are verified. Preserve the journal and checkpoint
independently when backing up an index. A restore requires the trusted derivation snapshot digest,
the exact current journal head and a current time supplied by the caller.

`restoreView` evaluates required derivations and independent alternatives before a load.
An index restored from before a withdrawal quarantines derived chunks, vectors, cached answers,
lessons, thumbnails, candidate sets, render packets, evaluation receipts, stems, drafts,
fingerprints and splits. An independently permitted source of the same content can still serve.
Both synchronous loads and async completion check the authority again before returning. The
Drive ports pair a revision-bound lookup and current rights decision. The memory port matches
the exact sealed record digest. Use `restoreTrusted` for evidence backup restore.

```sh
pnpm test governance/revocation-replay packages/ingest-drive packages/memory labs/evidence-sync
```

The tests cover cold starts, independent identical sources, stale and incomplete snapshots,
interrupted checkpoint writes, duplicate event delivery, reauthorization, pending results,
expiry and clock regression. Reports contain totals and an epoch. Storage access and publisher
authentication are caller responsibilities. Keep snapshot bytes in the evidence store and pass
its approved provenance into this API. A lost checkpoint or restoration of both authority stores
from an older backup needs independent recovery evidence. Distributed editions and external
backups need separate handling.

Rollback restores disposable index versions through the same authority forward. Preserve the
current journal, trusted head and effective withdrawals during recovery.
