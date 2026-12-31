# Incidents

Finds incidents in the signals of a system and writes an investigation report for each. Specified in [#92](https://github.com/GeneratedArt/model/issues/92). It posts nothing and changes nothing.

| Function               | Arguments            | Data                                 |
| ---------------------- | -------------------- | ------------------------------------ |
| `createIncidentReport` | `scopeAlias, window` | a report and an issue draft for each |
| `inspectIncident`      | `incidentRef`        | one of them again                    |

The host lists the Workers, queues and CI receipts of a scope in a `SystemMap`. Everything is read through the [metrics](../metrics/README.md) and [logs](../logs/README.md) lanes. A part that cannot be read is named in the report, and the others are still used. Windows are up to 6 hours.

## Detection

`detect` replays the samples from the start. It keeps no state, so the same input gives the same incidents, and repeated alerts are one incident.

`IncidentStore` partitions readings by principal, project, environment and scope, and every report replays all of them. So the result depends on what was read, and not on the order or size of the windows. A report covers the incidents that touch its window and uses every reading around them. A later reading of the same minute replaces an earlier one, unless it saw less. Minutes between two readings are reported as `history: not_read`.

- A rule opens at one level and closes at a lower one, each after several windows in a row.
- A rate needs a minimum number of events.
- A gap breaks both counts. A partial count can open an incident and never close one.
- Queue rules need proof of work. A minute without finished messages cannot show a recovery. If nothing was written or waiting either, or the provider has no row for it, the queue was idle, and the minute is skipped. Otherwise it is a gap. Three minutes with work and without dead letters end an incident, also with idle minutes between them.
- An incident is `recovered` after enough complete samples below the lower level. If the newest sample is missing or old, it is `unverified`.
- When a condition returns, it is a new incident with `revivedFrom`.

| Default rule         | Opens                                                                                                   | Closes                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `queue_dead_letters` | 1 message, 1 min                                                                                        | none for 3 min                                                                                    |
| `queue_delay`        | 60 s, 2 min                                                                                             | 15 s for 3 min                                                                                    |
| `queue_stalled`      | messages wait and none is finished for 5 min                                                            | some finished and no more waiting, 3 min                                                          |
| `queue_growing`      | the lowest backlog of 5 min rises by 5 over 15 min, with 15 arrivals and less than half finished, 5 min | empty, below where it was 10 min before, or no higher while as much is finished as arrives, 3 min |
| `worker_error_rate`  | 5 %, 2 min                                                                                              | 1 % for 3 min                                                                                     |
| `build_failure`      | 1 failed build                                                                                          | 1 good build                                                                                      |

These levels are starting points and were not tuned on real data.

## Report

A report has a timeline, changes near the onset, other incidents at the same time, competing hypotheses, missing evidence, read-only next steps, and for each hypothesis a fix, a way to check it, and a possible rollback. Its digest covers all of it.

- Each hypothesis lists what supports it, what speaks against it and what is missing. `high` confidence needs two findings in favour, none against and none missing. A deployment or commit before the onset never gets above `medium`, because order in time shows no more than that.
- `causeEstablished` is always `false`.
- `IssueDraft` is text for a person to review, with `posted: false` and `visibility: "private"`.
- `noteFromModel` keeps what a model says beside a report, as plain text, marked as not verified. It cannot change the report.

## Scenarios

[`scenarios.ts`](../../../test/signals/incidents/scenarios.ts) has 17 invented cases around a preview queue, a capture Worker and a static site build, each with the expected result written first: capture timeouts, with and without a deployment, readable logs or queue metrics; failed builds with a lost log; storage failures; bursts; flapping; a single bad minute; a returning fault; a stopped consumer; metrics that stop.

[`baseline.json`](../../../test/signals/incidents/baseline.json) pins the requests, incidents and report digests of each. The test prints the time and does not judge it.

## Limits

- The scenarios are synthetic. They show that the logic does what it says, not that it finds real incidents.
- `IncidentStore` is in memory. Durable private storage belongs to [#75](https://github.com/GeneratedArt/model/issues/75).
- A window that reaches further back can find an earlier start, and so a new fingerprint. The old reference leads to the same report.
- Readings are kept for 12 hours before the window that was asked last, and longer for an incident that is not over. At most 50,000 are kept for a scope; past that a report says `history: truncated`.
- An alias that the host removes from the `SystemMap` is no longer used, but its stored reports can still be read.
- Two slow minutes open `queue_delay` when at most 10 minutes without finished messages lie between them, not counting the time that the later message had waited.
- `queue_stalled` needs five minutes with rows and without finished messages. A minute with a finished message starts the count again, also without a row for the backlog. Minutes without rows are skipped, so on a quiet queue it takes longer, and it never opens when messages wait but nothing is written. A consumer that needs over five minutes for each batch looks stopped.
- A minute without a row for the backlog counts as an empty queue only if at least as much was finished as arrived, or if there was no work. Otherwise it is unknown. If something was finished and no arrivals were reported either, a row may be lost, so the minute cannot end an incident, unless the backlog before and after it shows how many arrived. On a very quiet queue without backlog rows a `queue_stalled` can therefore stay open.
- A sudden load of many times the usual, or a consumer that empties the queue every 20 minutes, can open `queue_growing` until the backlog falls.
- `queue_growing` starts where the backlog began to rise. A queue that finishes more than half of what arrives does not open it, however long it falls behind. That shows as `queue_delay` when messages wait for a minute or more. The same holds when messages arrive in steps more than 5 minutes apart. When it is `recovered`, an old backlog can still wait: look at `queue_delay` too.
- No row can also mean that the metrics were lost. Such minutes are skipped as idle, so they can lie between the good minutes that end an incident.
- An answer has at most 20 packets and 200 KiB of them. The newest are kept. The answer is then partial, `older incidents: left out`. `leftOut` has the references of those that only did not fit, and `inspectIncident` returns them.
- A report lists at most 60 entries of its timeline and 50 each of related changes, concurrent incidents and gaps. `missing` counts the rest. The hypotheses weigh everything.
- An incident names at most 1,000 signals, the first 100 and the last 900. The report says how many it does not name.
- `IncidentStore` keeps the time and gaps of a report. `inspectIncident` repeats them for the same principal while the host still grants access to the report’s system.
- Storage trouble is seen through log categories. Bucket state itself is not read yet.
- Cost spikes are found in [usage](../usage/README.md) and do not open incidents.
- CI and deployment receipts are the shared `Receipt`. The host says what each one is about. No producer of CI receipts is merged yet.

## Recovery

`partial`: read the missing evidence in the report, and run it again after the newest minutes have settled. `not_found`: the reference is wrong, or belongs to another project or an earlier process.

```bash
node scripts/test.mjs packages/cloudflare/test/signals/incidents
```
