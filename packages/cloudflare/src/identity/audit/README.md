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

## Changes

1. `intent` is stored before anything is sent. If that fails, nothing is sent. A target has at most one open change.
2. The broker signs one request for one intent.
3. `result` settles it, unless its status is `unknown` or `partial`. It must come from the same principal and request. A result that sent nothing cannot settle a change that was signed before.
4. `reconciliation` says what a reading of the provider showed. It names the approval and is about the last step under it. It settles what stayed open, and it may confirm or correct an answer.

Only a step that ended as `ok` counts as done. If a reading corrects `ok` to `failed`, the step is the next one again, and the same approval still allows it.

**Recovery.** After a crash, `open` lists what has no known result. Read the target, then append a `reconciliation` with the approval of the open change and what you found. Never repeat the change first.

A tool (#69) that makes a change also leaves an `intent` and a `result`, named `tool.<id>` and without a target. They are kept, but they open and settle nothing, and nothing can be signed for them.

## The chain

Each project has its own chain, and each link covers the one before. `verify` finds changed, missing, moved and removed receipts, and changes that were closed without one. It counts synthetic and observed receipts separately.

`withdraw` removes the content of a receipt and appends a tombstone with a reason. The link stays. A random value in each receipt stops anyone from guessing the removed content from its digest.

**Whoever can write the file can rebuild the whole chain.** To notice that, or receipts cut off at the end, keep `checkpoint` somewhere else and pass it to `verify`.

## Limits

- Nothing deletes receipts by age. How long to keep them is a decision for the owner, and `withdraw` works on one receipt.
- Cloudflare's own audit log is not read.
- Export is `page`. There is no file export.
