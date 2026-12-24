# Evaluation cohorts and promotion gates

Owned by [#6](https://github.com/GeneratedArt/model/issues/6). Fixes the rules before any result exists, then applies them. It never promotes anything.

```bash
node evaluation/protocol/src/cli.ts gate <cohort.json> <results.jsonl> --seen <cohort.json> --leaks <report.json>
node evaluation/protocol/src/cli.ts score <cohort.json> <key.json> <answers.jsonl> --repo <clone> --verifier <id> --candidate <id>
```

## Levels

| Level | Means                                     | Gate                                                               |
| ----- | ----------------------------------------- | ------------------------------------------------------------------ |
| L0    | Research evidence and provenance          | Every claim resolves to pinned sources whose bytes match           |
| L1    | Repository-aware engineering assistant    | 45 of 50 held-out questions, with valid citations                  |
| L2    | Supervised software engineer              | 40 of 50 bounded repairs, independently accepted                   |
| L3    | Independent specialist engineer           | 70 of 100 multi-file tasks accepted **and** 90 of 100 oracles pass |
| L4    | Coordinated autonomous engineering team   | 180 of 200 routine tasks. Conditional on L3                        |
| L5    | Continuously improving engineering system | Three fresh cohorts, in [#37](../qualification)                    |

These are proposed thresholds. **No model holds any level.** No cohort has been run.

## Dispositions

The worst one wins, and every reason is reported.

| Disposition  | When                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `invalid`    | Overlap, leaked answer, wrong revision, replaced oracle, self-review, changed policy, duplicate result, start before freeze   |
| `failed`     | One violation or critical regression. No average offsets it                                                                   |
| `incomplete` | A result, check, oracle, review, receipt, time measurement or leak check is missing, or a review covers another output digest |
| `not_met`    | Complete evidence below the threshold                                                                                         |
| `met`        | Complete evidence at the threshold                                                                                            |

`qualifies` needs `met`, a held-out cohort and observed evidence. It lets an owner decide. `promotion` is never better than `requires_owner_decision`.

## Rules

- **Scoring.** An answer needs every expected fact, no unrequested value, only citations that resolve to their exact bytes at the pinned revision, and one that covers an expected line. A right answer without that is `unsupported` and does not count. Abstaining is correct only where the evidence cannot answer.
- **Exclusions.** The denominator is always the whole cohort. An excluded item counts as not accepted, so nobody gains by excluding one.
- **Budget.** One attempt per item, with a time limit per level. Over budget is not accepted. Unmeasured time is incomplete. Unmeasured cost is reported as unknown and never as zero.
- **Independence.** Inputs, repair lineages and project families never cross a split. A held-out item must be newer than everything the candidate has seen. Within a cohort, each lineage appears once.
- **Policy.** Only the published policy for a level is applied. A cohort that pins an easier one is invalid.
- **Receipts.** Each item needs its own receipt and its own decision. A reviewer who wrote the cohort is refused.
- **Leaks.** Every private answer has a random canary. A canary, salt or distinctive value found in anything the candidate can read invalidates the cohort. Short and numeric answers cannot be searched for, and the report counts them. A leak check names its cohort, configuration and sources. One for another run is invalid, and one that searched nothing is incomplete.
- **Earlier cohorts.** The gate compares with the cohorts it is given. `seenCohorts: 0` means none was declared, not that none exists.
- **Intervals.** A 95% Wilson interval is always shown and never used to pass a gate. 45 of 50 has a lower bound of 79%.

## Private answers

A manifest commits to each answer with a salted digest. The key lives outside every Git work tree with owner-only permissions. `openAnswerKey` refuses any role but `verifier`, a named candidate, a key that others can read, and any CI environment. It checks who the caller says they are. It does not authenticate them.

To replace a leaked, stale or disputed cohort, write a new one with new lineages. Never edit a frozen one.

## Frozen cohorts

[`l1-website-363e142-a`](cohorts/l1-website-363e142-a.json): 50 questions about `GeneratedArt/website` at `363e142`, 5 of them unanswerable. Status: **spent**. It was run once, on `apps/ask` at `5f3a199`, a search tool without a model. The target of 45 was missed: at most 36 of 50 on the strict reading. Findings went back to its author, so the cohort cannot be held out again. No model has been evaluated on it. The questions and key are held privately by the programme owner. One person wrote both and judged the run, and a second verifier has not yet checked the key. All citations were checked against committed bytes.

There is no L2, L3 or L4 cohort yet. Session 05's fixtures ship with their answers, so they are examples and not holdouts.

## Limits

- Principals are names. Authenticating them is the caller's job.
- `family` and `lineage` are assigned by the cohort author. The code compares labels and cannot tell whether a label is honest.
- `src/synthetic.ts` builds synthetic cohorts and results. They test the gate and say nothing about a model.

Rollback: remove this directory's `src`, `test` and `cohorts`. Nothing on `main` depends on it.
