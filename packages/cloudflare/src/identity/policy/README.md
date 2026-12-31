# Policy and approvals

Decides from what is stored, never from what a caller says about itself, for [#74](https://github.com/GeneratedArt/model/issues/74). `createIdentity` builds all four identity lanes on one private file.

```ts
const { grants, policy, broker, log, approvals } = createIdentity({
  ...{ path, keys, manifest, localOperations, vault, http, clock, planIsCurrent },
});
await policy.authorizeTool(question); // for the tool registry (#69)
await policy.authorize(request); // Authorizer, for the transport (#76)
await policy.consume(context, use); // ApprovalGate, for the plan executor (#83)
policy.explain(request); // every reason against, for an operator
```

`manifest` holds the reviewed operations of the provider (#73). A descriptor that differs from it in any field is refused, so an operation cannot claim a lower risk. Tools and operations are granted separately, and both are needed. `localOperations` are those that run here and send nothing, such as `PLAN_OPERATION` of the planner and the `iac.*` ones. Without the first nobody can make a plan. The broker never signs one.

| Risk                  | Roles                       | Approval                                 |
| --------------------- | --------------------------- | ---------------------------------------- |
| `READ`, `PLAN`        | session, operator, reviewer | none                                     |
| `DEV_WRITE`           | session, operator           | operator. Outside development, the owner |
| `HIGH`, `DESTRUCTIVE` | operator                    | owner                                    |

The risk is that of the whole plan, which can be higher than that of its operations: a change in production counts as `HIGH`, and the planner raises it for some values. So a session can propose such a plan, but only an operator can ask for its approval and run it.

[`rules.ts`](rules.ts) is authoritative. The digest of the policy is its revision.

## Approvals

A person signs a `change-approval/1` elsewhere. It holds the `ApprovalBinding`: plan digest, project, requester, environment, risk, policy revision, grant revision, expiry and the ordered steps. Each step has its operation, its target and the `requestDigest` of the call as it was planned, so nobody can get a harmless body approved and send another one.

A planned call may hold placeholders for provider values. The broker fills in none. It checks that an ID is the one in the caller's own grant. A value that an observer saw, such as a new version ID, is only known to be one line of text, and the approver should read it that way. See [planner](../../change/planner/README.md).

- The caller presents an opaque reference, and nobody approves their own request.
- An approval is used up once, in any process and after any restart. Another process may finish an interrupted plan, with a new request ID but as the same principal. The planner must confirm that the plan is still current, and no answer means no.
- Steps run in order. Each step gets one signature under one approval, however it ended, so trying again needs a new approval. After an uncertain result nothing else touches that target until a reading settles it.
- An approval ends with its expiry, after an hour, or with any change to the grant or the policy.

## Limits

- `authorizeTool` and `authorize` are advice to honest callers. The [broker](../broker/README.md) asks again before it signs, and that is what stops a hostile one.
- A signature is not a person. Whoever holds the key of an approver can approve.
- Phase `fixtures` is the only one. Another phase, or a live provider, is refused.
- The reasons name rules. Do not show `explain` to a model: it helps with guessing.

A policy instance binds its decision revision to a private snapshot of the
configuration. To change the rules, initialize a new policy revision and
invalidate approvals bound to the old one.
