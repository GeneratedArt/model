# Private receipts

Records what was asked, refused, tried and found, for [#75](https://github.com/GeneratedArt/model/issues/75).

```ts
const { log } = createIdentity(options); // from identity/policy
await log.append(event); // AuditSink. Rejects when nothing was stored
log.page(context, filter, { cursor, limit }); // the caller's own project and environment
log.open("alpha"); // changes without a known result
log.verify("alpha", checkpoint);
```

A receipt has only codes, aliases, digests, numbers and times. No field takes text, so a provider message, a token or customer data cannot get in. [`log.ts`](log.ts) has the exact shape.

`activity-receipt/2` also names the version of the operation and the digest of the manifest that defines it, or null for an operation that no manifest has. An event without them is refused, so whoever changes something has to send them, or nothing is sent to the provider. Receipts of version 1, from before, stay as they were written. `page` shows `unknown` for both fields there, and one chain can hold both versions. If `closeUnsent` closes an old intent, its receipt is of version 1 too, because nobody knows the rest. Which change a receipt is about does not depend on these fields, so a reading after a manifest update can settle an older change. An older program that reads a file with version 2 reports `changed_receipt`.

## Changes

1. `intent` is stored before anything is sent. If that fails, nothing is sent. A target has at most one open change.
2. The broker signs one request for one intent, and the signature gets a link in the chain.
3. `result` settles it, unless its status is `unknown` or `partial`. It must come from the same principal and request. A result that sent nothing cannot settle a change that was signed before, and nothing is `ok` that was never signed.
4. `reconciliation` says what a reading of the provider showed. It names the approval and is about the open change of its target, or else about the last step that was signed. While an unsigned intent for the target is open, `ok` is refused, and any other result settles that intent first. If the change and the reading both say which state they started from, the two must agree. It settles what stayed open, and it may confirm or correct an answer. `unknown` or `partial` opens the change again.

Only a step that ended as `ok` counts as done. A step that failed after it was signed needs a new approval.

**Recovery.** After a crash, `open` lists what has no known result. Read the target, then append a `reconciliation` with the approval of the open change and what you found. Never repeat the change first.

A tool (#69) that makes a change also leaves an `intent` and a `result`, named `tool.<id>` and without a target. They are kept, but they open and settle nothing, and nothing can be signed for them.

## The chain

Each project has its own chain, and each link covers the one before. `verify` finds changed, missing, moved and removed receipts. It also replays them and finds any difference in the table of changes, which the broker reads. It counts synthetic and observed receipts separately.

`withdraw` removes the content of a receipt and appends a tombstone with a reason. The link stays. Receipts that belong to a change cannot be withdrawn. A random value in each receipt stops anyone from guessing the removed content from its digest.

**Whoever can write the file can rebuild the whole chain.** To notice that, or receipts cut off at the end, keep `checkpoint` somewhere else and pass it to `verify`.

## Limits

- **Whoever can call `append` is believed.** That is the transport and the planner, inside the host's process. A false report can mislead a person, or let the plan go on after a step that failed. A reading is taken from any principal, because a change may outlive the grant of the one who made it. It cannot get a second signature for a step.
- Nothing deletes receipts by age. How long to keep them is a decision for the owner, and `withdraw` works on one receipt.
- Cloudflare's own audit log is not read.
- Export is `page`. There is no file export.

## An intent that was never signed

A process can stop between storing an intent and signing it. Nothing was sent, but the target stays blocked. If the target meanwhile looks as if the change was made, for example by hand, every `ok` reading is refused and the plan ends as `unknown`. `closeUnsent` answers this for the planner. It returns true only if no request was signed for the step, and closes an open intent in the same transaction, so that none can be signed later. It also leaves a mark in the chain. An intent for that step that arrives later, from a process that slept or whose clock is wrong, is refused. If a request was signed it returns false, and the provider has to be read. It throws if the approval does not have that step, if the state it is said to start from fits nothing that is known, or if it cannot tell two steps apart. Only the one who asked for the plan, or somebody with a grant for this operation on this target, can ask. It still answers after the approval was revoked, because closing allows nothing.

**It helps only with a planner that asks**, as [this one](../../change/planner/README.md) does.

A mark is about one starting state, or about every state if the caller names none. If a plan makes the same change from the same state twice, its second one always needs a person.

The log assigns event ID, timestamp, salt and receipt schema. Inputs carrying
any of those storage fields are refused before appending. The old receipt
reader remains available for archived events.
