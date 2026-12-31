# Plans

Every change goes through a plan: propose, approve, carry out, check, and undo if needed. This is [#83](https://github.com/GeneratedArt/model/issues/83). It works only against a fixture provider, because the [transport](../../core/transport/README.md) refuses to change a live one.

```ts
import { ChangePlanner, PlanExecutor, PlanJournal } from "@generatedart/cloudflare/change/planner";

const { baselineRef } = await planner.baseline(context, "queue.configure", target);
const { ref, plan } = await planner.plan(context, {
  changeKind: "queue.configure",
  target,
  desiredSpec,
  baselineRef,
  findingRef: null,
});
// Somebody else approves exactly `approvalUse(plan, approvalRef).binding`.
const receipt = await executor.execute(context, { planRef: ref, approvalRef });
const recovery = await planner.planRecovery(context, ref); // another plan, another approval
```

## Adding a kind of change

A lane registers a `ChangeKind`: a closed schema for what is wanted, observers that reduce the provider's answer to a small state, and a `plan` function that returns steps. The planner rejects a step unless

- its operation is in the manifest, enabled, really a change and not one that carries a secret;
- it has an effect that an observer can see;
- it says what can be done afterwards. `reversible` and `compensable` steps bring their recovery call along. A `reversible` one must lead back to exactly the state before it. `inert`, `forward_only` and `irreversible` steps have none. An `inert` one, such as an uploaded version without traffic, may stay behind;
- it holds no provider ID. `{ "$id": "zone_id", "of": ref }` and `{ "$see": "versions", "of": ref, "output": "v3" }` stand in for provider values until the request is sent.

Undoing is a change of its own. A recovery call can carry a `risk` above that of its step, and `notes` for whoever approves it: undoing a longer retention deletes messages. If a kind gives no notes, the recovery plan says that they are missing.

A kind can have a `screen` for what the request alone shows, such as a name that nobody registered. The planner asks it before it reads anything, so that such a request costs none.

A kind can also have a `recheck` for what no observer sees, such as the proof of a backup. The executor asks it before it uses the approval and again before each step.

An observer can also report a `problem`, such as a failed health check. The plan then stops with the step in place, ready to be undone. A recovery does not stop for it: once the former state is back, the recovery `succeeded`, its reason names the problem, and the resources are free for another plan. An observer always returns the same fields, with null for what is not set.

## Shapes

`PLAN_SCHEMA`, `RECEIPT_SCHEMA` and `INTENT_SCHEMA` are closed JSON Schemas. `parsePlan` also checks the digest, and that each step has the recovery that its class asks for. The journal checks every plan with it before storing it. `parseReceipt` checks the shape of a receipt, but nobody signs one, so it proves nothing. What is in `desiredSpec`, `params`, `body` and a state is up to the change kind and the manifest. [`examples.v1.json`](../../../test/change/planner/examples.v1.json) has one of each, and the tests say what is refused.

A receipt names the project, the environment, the policy and grant revisions and `manifestDigest`. The manifest behind that digest has the permissions of each operation and the revision of the provider's API description it was reviewed against. The journal records the original operation version at intent and the separate manifest and read operation versions at verification. A reversible recovery verifies the complete original observed state before atomically closing both plans.

## States

| Status                               | Meaning                                              | Next                                                                       |
| ------------------------------------ | ---------------------------------------------------- | -------------------------------------------------------------------------- |
| `validated`                          | Checked and stored. A refused start leaves it here   | approve and `execute`                                                      |
| `approved`, `executing`, `verifying` | Running, or its executor was interrupted             | `execute` continues, `reconcile` only reads                                |
| `succeeded`                          | Every effect was seen                                | `planRecovery` can undo it                                                 |
| `failed`                             | None of it is in place, or it was undone             | make a new plan                                                            |
| `recovery_required`                  | Some steps are in place and the rest will not follow | `planRecovery`, or `reconcile` if somebody already brought everything back |
| `unknown`                            | A step was sent and its effect cannot be told        | `reconcile`                                                                |

## What is guaranteed

- **Nothing is sent twice.** A step is stored before its request leaves. After that it is only read, also after a restart.
- **Nothing is sent on old facts.** Before each step the executor checks the plan's expiry (one hour by default), the approval, the policy and grant revisions and the state of the target.
- **A stop holds until a change is being signed.** Once the `signal` given to `execute` is aborted, no further change is begun, and the plan ends as `failed` or `recovery_required`. One whose signing had begun is followed to its end, and the caller waits for that, up to the deadline. A stop before the approval is used leaves the plan `validated`.
- **A plan that has not begun can be closed.** `close` makes sure that nobody starts it any more. `validated` alone does not say that nobody is about to: an executor may be in its first reads, and then `close` throws `conflict`. It needs the same permission as making the plan (`PLAN_OPERATION`), for every target of the plan. It is also the way out for an expired plan whose executor ended in its first reads.
- **One plan at a time per resource.** A stopped plan keeps its resources until it is cleared up. An executor that was replaced can store nothing more and frees nothing.
- **A request that never left is known as such.** An executor can stop between its record and the request. If the activity log offers `closeUnsent` and proves that nothing was signed, the step counts as never made, even if the target already looks as wanted. The plan ends and frees its resources.
- **Doubt stays doubt.** An unanswered or accepted request can remain `unknown` until an independent read verifies the expected effect or the activity log proves it was never sent. The journal retains the attempt, receipt links and its locks for manual reconciliation.

`execute` throws a `ConnectorError` if nothing was tried. Otherwise the receipt tells how it ended, step by step.

## For approvers and signers

- The binding of an approval has a `requestDigest` for each step. It covers operation, target, parameters, body and files, with the placeholders still in place.
- The transport refuses a call unless its approval has the digest and filling in the placeholders is the only difference. An ID must be the one the directory gives. A value from an observer is only known to be one line of text, so a reviewer should read `$see` as "whatever the provider or the policy file says at that moment".
- `CredentialLease.sign(request, call)` gets the approved call for a change and null for a read. `requireSignable` of `core/transport` builds the request again and compares every byte. It returns a copy of the request, and a signer should sign that copy. It is pure, so a signer in another process can use it with its own manifest and directory.
- `planner.planIsCurrent(context, digest)` tells an approver whether the plan is untried, not expired and still fits its targets, `recheck` included. If that cannot be told, it throws.
- Making a plan asks policy about `PLAN_OPERATION` (`change.plan`). It is local, so a host that only knows the provider's operations must add it.
- An interrupted plan is continued with the same approval. A gate that also binds the `requestId` needs the one the plan was started with.

## Limits

- A lease ends 30 seconds after the deadline of the request. The [durable plan status](../../host-state/README.md) documents admission limits, retention and restart recovery.
- The provider has no conditional writes for most operations. Somebody else can still change a target between the last check and the request.
- The journal is SQLite on one machine, in a private directory outside every Git work tree. It holds no provider IDs.
- There is no way yet to close by hand an `unknown` plan, or a stopped one with a step that cannot be undone.
- Whoever continues an interrupted plan needs the principal and the request ID it was started with, because the approval may be bound to both.

```bash
node --test "packages/cloudflare/test/change/planner/*.test.ts"
```
