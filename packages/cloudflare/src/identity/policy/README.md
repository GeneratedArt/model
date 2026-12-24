# Policy and approvals

Decides from what is stored, never from what a caller says about itself, for [#74](https://github.com/GeneratedArt/model/issues/74). `createIdentity` builds all four identity lanes on one private file.

```ts
const { grants, policy, broker, log, approvals } = createIdentity({
  ...{ path, keys, manifest, vault, http, clock, planIsCurrent },
});
await policy.authorizeTool(question); // for the tool registry (#69)
await policy.authorize(request); // Authorizer, for the transport (#76)
await policy.consume(context, use); // ApprovalGate, for the plan executor (#83)
policy.explain(request); // every reason against, for an operator
```

`manifest` returns the reviewed entry of an operation (#73). A descriptor that differs from it in any field is refused, so an operation cannot claim a lower risk. Tools and operations are granted separately, and both are needed. The planner's own `PLAN_OPERATION` is not in the provider's manifest, so the host has to add it to `manifest`. Without it nobody can make a plan.

| Risk                  | Roles                       | Approval                                 |
| --------------------- | --------------------------- | ---------------------------------------- |
| `READ`, `PLAN`        | session, operator, reviewer | none                                     |
| `DEV_WRITE`           | session, operator           | operator. Outside development, the owner |
| `HIGH`, `DESTRUCTIVE` | operator                    | owner                                    |

[`rules.ts`](rules.ts) is authoritative. The digest of the policy is its revision.

## Approvals

A person signs a `change-approval/1` elsewhere. It holds the `ApprovalBinding`: plan digest, project, requester, environment, risk, ordered steps with targets, policy revision, grant revision and expiry. It also holds one **request digest** per step:

```ts
requestDigest({ operationId, query, headers, body }); // query without "?", the rest as sent
```

Of the headers, `content-type`, `if-match` and `if-none-match` count: the same bytes are another script under another multipart boundary. `ApprovalBinding` names operations and targets but not their arguments. Without these digests, someone could get a harmless body approved and send another one. The planner (#83) must supply them to the person who approves.

A step whose body holds a value that exists only after an earlier step, such as a new version ID, has no digest yet and cannot be approved. That is open between this lane and #83.

- The caller presents an opaque reference, and nobody approves their own request.
- An approval is used up once, in any process and after any restart. Another process may finish an interrupted plan, with a new request ID but as the same principal. The planner must confirm that the plan is still current, and no answer means no.
- Steps run in order. Each step gets one signature under one approval, however it ended, so trying again needs a new approval. After an uncertain result nothing else touches that target until a reading settles it.
- An approval ends with its expiry, after an hour, or with any change to the grant or the policy.

## Limits

- `authorizeTool` and `authorize` are advice to honest callers. The [broker](../broker/README.md) asks again before it signs, and that is what stops a hostile one.
- A signature is not a person. Whoever holds the key of an approver can approve.
- Phase `fixtures` is the only one. Another phase, or a live provider, is refused.
- The reasons name rules. Do not show `explain` to a model: it helps with guessing.
