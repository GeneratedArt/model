# Local telemetry and budgets

Makes the cost of independently accepted work visible, and stops work when a budget runs out. Owned by [#15](https://github.com/GeneratedArt/model/issues/15). Everything stays on this machine, in a directory only its owner can open, outside every Git work tree.

| Part                                | Does                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `sampleFromEvent`, `validateSample` | Reduce a gateway event to an allowlisted sample                                              |
| `TelemetryLog`                      | Daily local files. Every write applies the age limit and size cap. Use `record` in `onEvent` |
| `countReviews`, `report`            | Aggregate by route, device, workload and evidence class                                      |
| `Budget`, `runWithinBudget`         | Reserve worst-case use before work starts, and stop when a cap is reached                    |

## Rules

- **Allowlisted.** A sample has a fixed set of fields. Workloads, devices, models and reasons must be declared up front. Anything else is rejected, except an undeclared reason, which becomes `other`. There is no field for prompts, embeddings, wallets, document IDs, screenshots or timestamps finer than a day.
- **Unknown stays unknown.** Totals carry a count of samples that were not measured. Energy comes only from a meter. A cost needs a rate with a dated source.
- **Failures cost.** Unit cost divides all device time by accepted results. That includes failed, retried and cancelled work, and first runs. Zero accepted results give no unit cost. Token use is unknown when an earlier attempt failed, because that attempt may have used some.
- **Accepted means independently reviewed.** Acceptance comes from `Decision` records. The latest verdict on each digest stands until it expires. A revocation withdraws it, and an abstention changes nothing. A job counts once however many of its outputs were reviewed. The review and the job must both be observed to count as observed.
- **Missing work is not cheap work.** A report covers a period and counts only results whose job falls inside it, so results that outlived their samples do not share recent cost. The log keeps a count of samples its size cap dropped (one byte each, beyond the cap), `record` could not store, an interrupted write cut short, or a later change to the declared names made unreadable. A report that knows samples are missing gives no unit cost. More accepted results than successful jobs is an error, because the two inputs contradict each other.
- **Synthetic data stays separate** in every report.
- **First runs are kept apart.** Latency percentiles cover successful steady-state jobs only. `firstTokenUs` includes transport, prefill and the first decode step, because a client cannot separate them.

## Budgets

A job reserves its worst case, so concurrent jobs cannot overshoot together. For embeddings and reranking the worst case is the context limit times the number of items. Use that was not measured is charged as reserved, and so is a failed request, unless the runtime reported more. A runtime that ignores its output limit and reports nothing is charged only as reserved, because text does not show how many tokens it took. A runtime that claims zero tokens for an answer did not measure it, and it cannot claim a shorter prompt than the gateway counted. Apart from that, its counts are taken as reported. The first refusal stops the budget permanently, aborts running work through `budget.signal` and calls `onStop` once. A spend cap refuses work whose cost is unknown.

`busyUs` counts the time a runtime slot was held. With a concurrency above one, slots overlap and the sum exceeds wall-clock time, so shared-device cost is then overstated.
