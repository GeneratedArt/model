<!-- checked 2026-12-24 -->

# Changes

How plans work: [planner](../../change/planner/README.md). Only fixtures can be changed today.

## Emergency stop

Any one of these stops a running plan before its next step. If you are not sure, do all three, in this order.

1. **Revoke the approval.** The plan stops. Others go on.
2. **Withdraw the grant**, or load one without changes. No plan of that project starts or goes on.
3. **Revoke the credential**, and delete the token at the provider. Use this if you do not trust the connector itself.

Then:

4. What was sent before the stop has happened or may have happened. Look at the receipt.
5. If the shadow monitor runs, stop it with an `emergency`. It stays stopped until an owner restores it.
6. Do not start the way back in a hurry. Go to [Halfway](#a-change-stopped-halfway).

There is no single button for all of it. Killing the process is the last resort: nothing more is sent, but the open step is in doubt.

## A change stopped halfway

The receipt says `recovery_required`: some steps are in place and the rest will not follow. The plan keeps its resources, so no other plan can touch them.

1. Read the receipt step by step. Only `verified` steps are in place.
2. Find out why it stopped. If somebody withdrew a right, ask them. Do not give it back to finish the change.
3. Make a recovery plan. It needs an approval of its own, and its risk can be higher than that of the change.
4. Read its notes and limits before you approve. Data written in between is not undone.
5. Carry it out, and compare the resource with the baseline.

The same plan never runs twice. If the recovery plan is refused, something else has changed the resource: go to [The plan no longer fits](#the-plan-no-longer-fits).

## Nobody knows whether it worked

The outcome is `unknown`, or the process ended in the middle.

1. Do not send it again. Do not count it as failed.
2. Wait. Some changes show only after a minute or more.
3. Reconcile. That only reads.
4. `succeeded`: done. `failed`: none of it was in place when it looked. For KV and queues, look again some minutes later before you make a new plan, because they can show a change late. `recovery_required`: go to [Halfway](#a-change-stopped-halfway).
5. Still `unknown`: a person looks at the resource in the provider's dashboard and writes down what is there. Nothing in the connector can close such a plan by hand yet, so escalate it.

To let another process carry on after a crash, use the same principal. The request ID may be a new one. Anybody else is refused.

## The plan no longer fits

`stale_state` or `conflict`: the resource is not as it was when the plan was made.

1. Find out who changed it. Ask before you undo somebody's work.
2. Take a new baseline and make a new plan. The old approval does not count for it.
3. Do not put the old value back only to make the plan fit.

## Before a change: is there a way back?

| Change                        | Way back                                                                                                                                | Not covered                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Worker version, deployment    | Deploy the former version. Only the 100 latest are possible, and not if a binding of it is gone or a Durable Object migration ran since | Everything the code wrote: D1, KV, R2, queues, Durable Objects |
| Setting, DNS record, WAF rule | Set the former value                                                                                                                    | What visitors met in the meantime. DNS stays in caches         |
| D1 content                    | Time travel to a point in the last 30 days, 7 on the free plan. **It overwrites the database where it is**                              | Everything written since that point                            |
| R2 object                     | Only a copy that you made before                                                                                                        | R2 keeps no older versions for you                             |
| KV value                      | Only a copy that you made before. A read can be old for 60 seconds or more                                                              |                                                                |
| Deleted queue                 | A new, empty one                                                                                                                        | The messages                                                   |

**Rolling a Worker back never restores data.** If the new version changed a table, the old code meets the new table.

Before a change that touches stored data there must be a copy or a restore point, and somebody must have restored one like it, at least once, somewhere else. A backup that nobody has restored is a hope.

Sources: [Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/), [D1 time travel](https://developers.cloudflare.com/d1/reference/time-travel/), [KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/).

## Nothing to go back to

The step was `irreversible`, or the former version cannot be deployed any more.

1. Stop asking for a recovery. The refusal is right.
2. Write down what is lost: which resource, since when, who used it.
3. Tell the owner now, before a repair.
4. Decide what stands in for it: a copy, a new empty resource, or an older state with a gap. Each one is a new plan.
5. Record why the plan was approved although there was no way back.
