# Specialist qualification

Owned by [#37](https://github.com/GeneratedArt/model/issues/37). Records which configuration of which specialist did what on which cohort, and works out what it may do now. The levels and gates come from [`evaluation/protocol`](../protocol/README.md).

**No model has been evaluated at any level**, and no 100-task cohort, 200-task cohort or L5 round exists yet. Every number in this package's tests is synthetic.

One retrieval tool, without a model, has run at L1:

| Date       | Candidate                                           | Cohort                                                                            | Result                                                                                                          |
| ---------- | --------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 2026-12-24 | `apps/ask` at `5f3a199`, default variant (`rerank`) | [`l1-website-363e142-a`](../protocol/cohorts/l1-website-363e142-a.json), 50 items | **Not met.** At most 36 of 50 could be accepted, and 45 are needed. 40 of 45 factual answers cite a right line. |

The 36 is an upper bound, not a score: it counts every output that cites a right line and contains the expected value, plus four abstentions. No independent reader judged the answers, because none could raise the result to 45. The key has one author and no second verifier. The cohort is now used up for this candidate. This run is not in a ledger, because it has no receipts or reviews.

```bash
node evaluation/qualification/src/cli.ts example
node evaluation/qualification/src/cli.ts verify /private/path/ledger.jsonl sha256:<known head>
```

## What the ledger holds

- **Run:** specialist, configuration, model, runtime, hardware, cohort, policy, harness revision, evidence generation, reviewers, outcomes by domain, cost, time, critical regressions and violations. Failed and unfinished runs are recorded too.
- **Approval:** an owner's decision on one qualifying run, with named domains and an end date.
- **Revocation:** withdraws a run, an approval, or anything a run rests on: configuration, policy, cohort, report, receipts, decisions, outputs, oracles or evidence generation. A digest that nothing rests on is refused, because it is probably mistyped.

Entries form a hash chain. It exposes edits and removals, but not a cut end or a replaced file, so keep the latest head somewhere else and pass it in. `verify` then reports how many entries came after it. Reading applies the same rules as writing, so an approval that breaks them is refused. Someone who can write the file can still invent a consistent run, which only `verifyRun` exposes. Identities are asserted and not authenticated.

## Rules

- A run is computed from its evidence. `verifyRun` recomputes it.
- Scope is the newest approval that still stands for that exact configuration. A changed model, prompt, tool or memory has no scope. If one configuration digest was used for two models, runtimes or variants, neither has scope.
- Each domain must meet the level's ratio by itself before it can be approved. A strong average does not carry a weak domain.
- One violation or critical regression fails a run at any score, and removes an existing scope. So does an answer that leaked in a later run.
- A total cost or time is `null` if any item was not measured.
- A cohort is used once per specialist. Comparing variants on a cohort uses it up.

## Levels

| Level | Fresh cohort                   | Requirement                                                                                               |
| ----- | ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| L3    | 100 multi-file tasks           | At least 70 accepted and 90 correct domain oracles                                                        |
| L4    | 200 routine tasks              | At least 180 accepted. Approved only on a standing L3 approval, and falls when that is revoked or expires |
| L5    | Three successive L3 or L4 runs | Better each time, no loss in any domain, in correctness or in safety, and rollback exercised each time    |

L5 is assessed against the ledger. The rounds must be every recorded run from the first one on, so a bad round cannot be left out.

L5 also reports whether the first and last 95% intervals are apart. If they overlap, the gain could be chance.

The harness gives each item one attempt. It can be resumed, but an interrupted item stays an error. Without authorized infrastructure every item is `not_run`.

## Before L3 can start

1. Two people write and check 100 new multi-file tasks with private answers and domain oracles.
2. An isolated runner is accepted by an independent reviewer (#17, #30, #34).
3. The owner approves a model, a machine and a budget.
4. Independent reviewers are named. They cannot be the specialist or its configuration's author.
