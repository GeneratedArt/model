# Metrics

Worker, queue and zone metrics. Specified in [#86](https://github.com/GeneratedArt/model/issues/86).

| Function               | Arguments                                                   | Data                          |
| ---------------------- | ----------------------------------------------------------- | ----------------------------- |
| `queryWorkerAnalytics` | `workerAlias, scopeAlias, metricNames, window, granularity` | signals                       |
| `queryQueueMetrics`    | `queueAlias, scopeAlias, metricNames, window, granularity`  | signals                       |
| `inspectServiceHealth` | `resourceKind, resourceAlias, scopeAlias, window`           | signals, assessment, problems |

The schemas are exported as `*_QUERY_SCHEMA` and `*_OUTCOME_SCHEMA`. `granularity` is `minute`, up to 6 hours, or `hour`, up to 31 days. One call makes at most 12 requests. One answer has at most 360 points, buckets times metrics, because a tool may answer with 256 KiB: by minute that is 6 hours of one metric or 90 minutes of four. A larger question is refused before anything is asked.

## How a dataset is read

GraphQL is sent only as one of the texts in `GRAPHQL_QUERIES`. No argument becomes part of a query. The transport finds the text by operation ID and fills in the account, zone, queue or script from the grant.

1. The settings of the dataset say whether the account may use it, which fields exist, how far back it goes and how much one query may ask.
2. The window is cut to what is kept, and split. Each part missing is a gap with a reason.
3. Rows are checked. A row for another resource or another time makes the whole part `scope_mismatch`. A full page is `truncated`.
4. After a refusal the remaining parts are not tried.

A bucket without a row is `no_rows`, never zero. Zero comes from a row, or for one kind of queue operation from other rows of the same bucket. The error query of a zone returns nothing for a good hour, so there zero needs a measured request count for that hour.

`inspectServiceHealth` judges each hour and the whole window, so a fresh outage is not averaged away. For a queue it compares failed deliveries and finished messages with what was written. It answers `no_problem_observed` only when every signal is complete, there were at least 20 requests or finished messages, no hour is doubtful, and, for a zone, a granted health check is active. Anything less is `unknown`. A queue that reports nothing is `unknown`.

## Grants

The settings of a Worker or queue dataset are about the account, so these tools also need a grant for the account as a target. Without it, the answer is `denied` and nothing is sent. Zone datasets and health checks need only the zone. A zone is its own scope, so its alias is also the `scopeAlias`.

## Permission evidence

Read on 2026-12-24 against `cloudflare/api-schemas` commit `194ec6f335455631b89ae8d33a1ceb991831076b` and the Cloudflare docs. Not tried against an account, so every GraphQL operation is disabled.

| Operation                  | Candidate              | Evidence                                                       |
| -------------------------- | ---------------------- | -------------------------------------------------------------- |
| GraphQL, account datasets  | Account Analytics Read | Named in the docs. `POST /graphql` is not in the schema.       |
| GraphQL, zone datasets     | Analytics Read         | The same.                                                      |
| Queue backlog dataset      | Account Analytics Read | Conflict: the docs write `queueBacklog…` and `queuesBacklog…`. |
| `GET /queues/{id}/metrics` | Queues Read            | Named in the schema.                                           |
| `GET /healthchecks`        | Health Checks Read     | Named in the schema. Needs a Pro, Business or Enterprise zone. |

## Limits

- The time dimensions of the Worker dataset are not documented. The settings are checked for them first, and the answer is `schema_drift` if they are missing.
- CPU time in microseconds is inferred from the examples in the docs.
- The newest 5 minutes are marked `settling`. That margin is ours.
- HTTP status is not a dimension of the Worker dataset, so `worker.http_5xx` is `unsupported`.
- `granularity` and `scopeAlias` are additions to the signature in the issue.

- `METRIC_ENTRIES` goes into the `extra` list of `createManifest`. The two REST reads are the shared `queues.metrics.get` and `health_checks.list`, which the shared manifest has switched on.

## Recovery

`rate_limited` and `budget_exhausted`: ask again later, for a shorter window. `schema_drift`: compare `dataset.ts` with the current dataset before changing anything. `not_entitled` and `denied`: stop. Do not ask for a wider permission to get around them.

```bash
node scripts/test.mjs packages/cloudflare/test/signals/metrics
```
