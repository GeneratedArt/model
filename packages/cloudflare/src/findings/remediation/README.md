# Remediation

Turns an open finding into a proposal, checks the result, and records decisions of people, for [#93](https://github.com/GeneratedArt/model/issues/93).

```ts
const proposal = propose(context, finding, { snapshot, profile, rules, now }, changeKinds);
draftIssue(finding, proposal); // text for a person, never posted
// Somebody approves and carries it out through the planner, or in a repository, or by hand.
const { outcome, finding: next } = verify(checker, finding, proposal, change, snapshot, after);
```

## A proposal

It names the exact resource, the values found and required, who is affected, the steps in order, alternatives, the way back and the retest. It is bound to the snapshot, the rules and the profile it was written for, and it changes neither the provider nor the finding.

| `by`         | Meaning                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `change`     | `intent` fits the [planner](../../change/planner/README.md). Add the `baselineRef` that the planner reads itself. If no lane offers the change, `unsupportedChange` names it. |
| `repository` | The fix is code or configuration under version control, such as a Worker's bindings.                                                                                          |
| `person`     | It needs a decision or a secret. No tool here takes a secret.                                                                                                                 |
| `none`       | No fix is known. That is not "nothing to do".                                                                                                                                 |

Three changes are proposed as an `intent`, in the shapes of [#89](https://github.com/GeneratedArt/model/issues/89) and [#90](https://github.com/GeneratedArt/model/issues/90): `zone.setting`, `dns.record` for `A`, `AAAA`, `CNAME` and `TXT`, and `r2.public_access` for the r2.dev address. The target aliases of the profile must be those of the network policy.

Firewall rules, Access policies, API Shield, custom domains of buckets and other DNS records go to a person. Their lanes plan from reviewed names that a snapshot does not have, or do not offer the change at all.

## The check

The person or agent who checks must be neither the author of the proposal nor the one who made the change.

- `fixed`: everything behind the answer was read after the change and after the problem was last seen, the problem is gone and nothing else broke. Only this resolves the finding.
- `still_there`: the same rule fails for the same resource, also in another way.
- `regression`: it is gone, and something else is wrong that was not wrong before, or is wrong with another value. That may be a partial improvement, so a person looks at it. `added` lists it.
- `unknown`: the evidence is partial, missing or older than the change, or the resource is not listed any more.

Another baseline, profile or rule version is refused, because the same state could then look fine without a fix.

If something was fixed without a proposal, write one from the last snapshot that showed the problem, with `now` at that time, and check it in the usual way.

## Leaving it

`dispose` records an accepted risk or a false positive. It needs a person from the host's own directory, a reason code, a reference and an end within 90 days. Rules of severity `high` or `critical` need the owner, even if the profile lowered the severity.

## Limits

- Independence is judged by principal IDs. The host must make sure that two IDs are two parties.
- `change.at`, `change.by` and `change.removed` come from the host. Take them from the planner's receipt. `removed` says that the change deleted something on purpose. Only then is a thing that is no longer listed taken for gone: a narrower grant hides it in the same way.
- A draft issue describes a weakness that still exists. It is marked private. Do not post it in a public repository.
- The planner checked an intent here with a stand-in for the lane. No proposal was carried out, not even against a fixture provider.
