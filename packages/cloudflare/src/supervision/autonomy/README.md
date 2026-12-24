# Shadow monitoring and phase gates

Owned by [#104](https://github.com/GeneratedArt/model/issues/104). Watches readings and records what a rule would have done. It says whether the evidence for a phase is good enough. **It never acts on a provider and no result here allows anybody to.** The only executor it takes is a simulated one.

```bash
node packages/cloudflare/test/supervision/autonomy/measure.ts
```

## Rules

An allowlist holds exact rules: one operation, one resource in one environment, one metric with a threshold, a cooldown, a budget, a check afterwards and an end date. It names the digests of the tools, the policy and the adapters it was written for.

- Only operations with the reviewed risk `DEV_WRITE` in development or preview can be on a list. `HIGH` and `DESTRUCTIVE` need a person each time, whatever the list says.
- An owner approves the digest of the whole list. The approval ends, and it does not count if the author of the list or the controller gave it.
- The list is copied and frozen. No method changes a rule, a limit, a gate or an approval. A new list needs a new approval.
- A reading has fixed fields and no text. One with an extra field, such as `approved`, stops the controller as a broken source.

## Starting and stopping

A controller starts stopped, also after a restart. An owner starts it with `restore`, for the stop they have looked at.

`stop` and `revoke` need only the project. A stop takes effect before it is stored, does not wait for a running step, and also holds if the log is broken. Then `stored` is `false`, and the controller is stopped after a restart anyway.

| It stops because            | Before `restore`                                                                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emergency`, `severe_alert` | Find out why                                                                                                                                                                  |
| `stale_metric`              | Repair the source. A reading from the future counts as stale                                                                                                                  |
| `source_failed`             | The same. The source threw or sent something malformed                                                                                                                        |
| `stale_approval`, `drift`   | Write a new list for the present revisions and have it approved                                                                                                               |
| `denied`                    | Look at the policy decision                                                                                                                                                   |
| `budget_spent`              | The rule fires too often. Look for the cause                                                                                                                                  |
| `conflicting_lease`         | Wait for the other work on the resource                                                                                                                                       |
| `action_uncertain`          | `reconcile`. It reads what happened and repeats nothing. Until then no restart is possible. What took effect is also checked, and a check that fails is a new stop to look at |
| `action_failed`             | Look at the resource                                                                                                                                                          |
| `postcheck_failed`          | The same. No answer from the check counts as a failure                                                                                                                        |
| `log_unavailable`           | Repair the log                                                                                                                                                                |

A reading without a value, a missing one and two for the same thing are counted as `unknown`. They are never read as quiet.

`rehearse` plays one proposal through against fixtures, once. It asks for the approval, the policy, the revisions and the age of the reading again and takes a lease on the resource.

## Gates

`evaluateGate` reads a scorecard of [#101](https://github.com/GeneratedArt/model/issues/101).

| Phase                   | Evidence    | Needs                                                                                                           |
| ----------------------- | ----------- | --------------------------------------------------------------------------------------------------------------- |
| `read_only`             | `real_read` | Retrieval 98 of 100, tool selection 95 of 100, all pages, no write, no leak                                     |
| `development`           | `dev_write` | 20 of 20 isolated trials                                                                                        |
| `security_intelligence` | `real_read` | 95% recall and at most 5% false positives, each on 100 cases                                                    |
| `supervised_production` | `dev_write` | 20 of 20 rehearsals, all receipts, every bad approval blocked                                                   |
| `limited_autonomy`      | `real_read` | 30 unbroken days in shadow, 98 of 100 proposals correct, 20 of 20 stop and restore drills, no severe regression |

The numbers come from #62 and #101. The evidence class of each phase is a proposal of this issue and needs an owner's agreement.

- A phase brings no other phase with it.
- The threshold and the verdict on the card are not used. Both are worked out from its counts.
- A metric that was not measured, or not for all cases, makes the gate `unknown`.
- A card of synthetic results (`mock`) or of another revision does not meet a gate.
- The host says which suite counts and how many cases each metric has. A card of another suite, or with another number of cases, does not meet a gate.
- The host looks up the review by the digest of the card. `reviewer` on the card is not used, because anybody can write it. A review by the builder does not count, and it expires.
- After that it is `awaiting_owner` until an independent owner has decided on `gateDigestOf(phase, card)`, which names both. `eligible` is a finding. No code here reads it as permission.

`shadowReport` reads the whole log and refuses one with a gap or an edit. It counts days, proposals and drills for such a card. Proposals without a person's label are neither right nor wrong. A look in which a rule had no usable reading does not count as watching. The report is `observed` only if every event is.

## Limits

- No scorecard with real evidence exists, so no gate is met today.
- Signals, policy, approvals and leases are stand-ins until #74, #75, #91 and #99 are merged.
- An approval is an answer of the host. Nothing here checks a signature.
- A port has 30 seconds to answer. Too late counts as no answer, and an action without an answer is uncertain. It stays so until its call has come back, because it can still take effect. If that never happens, only a new process can reconcile it, and then it has to be certain that the old one is gone. The log has no such limit, because a late write would break the chain. A log that hangs holds up everything except an emergency stop, which takes effect anyway.
- The log can lose its end without notice, so the store has to prevent that.
