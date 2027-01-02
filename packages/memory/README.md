# Engineering memory

Owned by [#13](https://github.com/GeneratedArt/model/issues/13). Keeps lessons that somebody
other than their author has checked, and can take each one back completely.

```ts
import { Memory } from "@generatedart/memory";

const memory = new Memory(path, { project: "website", admitters, grants });
memory.submit({ claim, topic: "preview.job", sources, repair, participants }, at); // pending, or quarantined
memory.decide(decision, at); // an admitter who took no part in the work
memory.publish(at); // one atomic generation
memory.search("capture cid", { purpose: "engineering", at });
```

Records are the shared contracts: `Claim`, `SourceRef`, `Receipt` and `Decision`. The path must be
private and outside every Git work tree.

## Life of a claim

`received → validated → sanitized → pending → approved → superseded`, with `quarantined` and
`revoked` reachable from any state.

| Step      | Fails when                                                                                                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Validated | Evidence is missing, stale, revoked, more restricted, from another project, or synthetic under an observed claim                                    |
| Repair    | The check was skipped, the fix has no patch, the failure or the pass does not repeat, the rerun tested another patch, or the repairer did the rerun |
| Sanitized | The statement has a credential, private link, email address, terminal output or more than 12 lines. It is never stored                              |
| Admitted  | The reviewer is not an admitter, took part in the work, cites unrelated evidence, skipped the rerun, or a rival claim stands                        |

A claim that contradicts an active one on the same topic must supersede it, and an older version
cannot replace a newer one. A lesson without a repair is allowed. It is served with `rerun: false`,
and `participants` must name whoever did the work, because no receipt does.

## Generations and removal

- `publish` stages the next generation, then switches in one transaction. After a crash the old
  one still serves.
- `rollback` serves an earlier generation again, superseded claims included.
- Every read also checks state, revocation, expiry, current evidence and purpose. A generation can
  therefore never bring back something revoked, and grants take effect without a publish.
- A claim is never less restricted than its receipts, sources or parents. A claim that rests on
  nothing needs a grant for its own ID.
- Revoking covers the same source or receipt under any other seal that memory has seen, even in a
  refused submission. The same source has the same project, ID and content. The same receipt has the
  same everything, apart from the time it was sealed.
- A revocation can come before its record. It then answers `applied: false` and `not_seen_yet`, and
  takes effect when that record arrives. Until then nothing links it to other seals of the same
  source, because a digest does not say what it is of.
- A refused revocation can be sent again.
- A different receipt that reuses the ID of a revoked one is flagged with `receipt_id_was_revoked`.
  It is admitted only when the reviewer gives the reason `reused_receipt_id_checked`.
- A claim can be derived from a run only while an admitted claim that has not expired rests on that
  run. It is withdrawn
  with the fix or the failure behind the run, and quarantined when no admitted claim is left.
- Revoking a claim, source or receipt follows every link to it, deletes statements and removes
  every passage, vector, answer and cache entry registered with `derive`. Revoking an approval
  quarantines the claim.
- `observeSource` quarantines claims whose source changed, and claims derived from those.
- `restore` needs the current revocation list and refuses one older than the backup. A restored
  claim is served once `observeSource` has confirmed its sources.
- Replaying a batch changes nothing. History is a digest chain that `verify` recomputes and
  compares with the tables. It runs on opening, and a file that fails is not served.

## For Session 3 (#10)

`Repair` in [`src/repair.ts`](src/repair.ts) takes three receipts and every other known run of either
revision. Each receipt needs the same check ID, the exact SHA, a non-null `patchDigest` on the
repair, and an actor. An adapter in `packages/ci-receipts` can build it from CI runs. Only
synthetic receipts have been used so far. Those include receipts from the CI collector on Session 3's
branch at `7a4ccb1`, tried by hand. No test here covers that, because the branch is not merged.

Receipts from CI name a runner as their actor, so they do not say who did the work. For those,
`participants` must name the author of the patch and of the lesson. The writer receipt and the CI
receipt must carry the same `patchDigest`. Copy it from whoever made the patch and do not compute it
again. A rebased patch has another digest and needs another rerun.

## Limits

- `verify` finds accidents and casual edits. Somebody who can write the file can recompute the
  digests as well.
- Expiry is judged at the time the caller gives. Whoever opens this to others must supply the clock.
- The checks for secrets look for known shapes. A secret in plain words gets through. After
  `password:` a value is taken for a secret unless it is clearly a reference (`this.password`,
  `refreshToken`, `DB_PASSWORD`), a type, a placeholder or a rule ("must be hashed"). Where that
  cannot be told, the note is refused and its text is not kept, so reword it and submit it again.
  The same checks cover the topic and the check names in receipts.
- A receipt names a check but not the version of the test behind it, so a failure "repaired" by
  weakening the test looks like a real repair. Such a claim is admitted only when the reviewer gives
  the reason `test_definition_checked`. That is their word, and nothing here can check it.
- Runs of the fix that did not settle the check, such as a timeout or a job that stopped early, do
  not block it. The fixer's own run counts. The reviewer must cite each of them.
- `participants` is what the submitter says. Nothing can prove that a name is missing.
- Principals are asserted, not authenticated. The caller must know who sent a decision.
- Conflict detection works by topic. Two claims with different topics can still disagree.
- A backup holds the statements that existed when it was made. Delete old backups after a
  revocation that requires erasure.
- A revocation for a digest known only from `derivedFrom` withdraws the claims that name it. Other
  seals of that record are refused only once the record itself has arrived.
- Revoking a claim early covers that digest only. The same claim sealed at another time has another
  digest, and nothing connects the two until one of them is known here.
- A claim revoked before it came keeps answering `not_seen_yet`, because its submission is refused
  without a trace.
- Refused decisions and submissions leave rows behind and nothing limits their number. The caller
  must limit who can send them.
- `verify` cannot notice that the stored identity of a record it does not hold was deleted, unless
  that record was revoked.
- `observeSource` must be told about changes. It does not watch anything.
- One writer at a time.

Rollback: revert the commit that added this package. Save `revocations()` before you delete the
private memory file, because nothing else holds that list.

## Journal-backed use

`GrantPort` requests include the exact sealed source or terminal evidence digest. The #204
`memoryGrants` adapter can map an engineering purpose to its explicit rights purpose and check
the independent withdrawal journal. Use the effective revocation list during restore, then
reconfirm sources and recheck scoped access before reading claims or derived values.

Use `Memory.restoreTrusted` for a recovery workflow with an external witness. Supply the current
withdrawals and a callback that checks the same witness before import and before the SQLite
transaction commits. If the witness changes, the import rolls back and can be retried on the
same empty store. Continue serving with a current purpose grant and a new observation of each
restored source revision.

## Verified learning

Open a fresh ledger with `MemoryOptions.authority` for structured learning. The authority looks up
exact SourceRef, Receipt and Decision digests in a host-controlled ledger. It must confirm their
origin and current standing. Review and revocation also require an admitter. Grant checks still
apply to each use. The authenticated mode persists across reopen and restore, and refuses to
silently convert an existing ledger of legacy claims.

`learningBytes` encodes a versioned category, permitted purpose and pinned model and runtime
revisions. Store the bytes in the private digest store and cite a SourceRef with
`LEARNING_MEDIA_TYPE`, the exact digest and length. Use null for revisions that do not apply.
The claim supplies its repository revision, statement, confidence, other evidence and expiration.
The purpose grant for the metadata SourceRef must be issued for the same purpose as the artifact.
`submitLearning` leaves the claim pending. For a verified fix, submit the failing, fixing and
independently rerun receipts with the exact patch digest. The independent admission must cite
every immediate source, including the metadata SourceRef.

`searchLearning` checks current admission and source grants, then reads the metadata through a
local digest lookup and verifies its bytes and purpose. A missing, corrupted or withdrawn
artifact withholds the lesson. Reapply the independently retained withdrawals on restore and
reconfirm sources before serving. Keep memory records and artifacts outside Git. Updating a
lesson changes the evidence ledger and retrieval only.
