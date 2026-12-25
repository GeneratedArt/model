# Logs, security events and builds

Specified in [#85](https://github.com/GeneratedArt/model/issues/85).

| Function                | Arguments                                  | Data                                          |
| ----------------------- | ------------------------------------------ | --------------------------------------------- |
| `getWorkerLogs`         | `resourceAlias, scopeAlias, window, level` | first page of records, counts                 |
| `queryLogs`             | the same, `limit, cursor`                  | records page by page, counts                  |
| `inspectSecurityEvents` | `zoneAlias, scopeAlias, window`            | counts                                        |
| `querySecurityEvents`   | the same, `eventKinds, limit`              | time, kind and source of each event, counts   |
| `inspectBuild`          | `buildAlias, scopeAlias`                   | result, commit, failure categories of the log |

## Log text never leaves

A log line can hold credentials, visitor data or text written to steer a model. So no function returns any of it. [`catalog.ts`](catalog.ts) maps a line to one of a fixed list of categories, and the rest of a record is time, level, result, status code and version alias. An unknown level or result becomes `unknown`, not the provider's word. A category is a pattern match and can be wrong. "0 failed" is good news only where the line clearly counts, as in "10 ok, 0 failed". Otherwise the line stays a failure, so a success that is written in an unusual way is a false alarm. Which words and field names can report trouble is a list, so "0 failed" beside an unlisted one, such as `throttled=12`, is still read as success.

Address, path, query, user agent, country and rule of a security event are not even selected in the query.

There is no text search, live tail, Logpush or export. The shared operation always sends `dry: true`, so the provider keeps no copy of the results, and the transport adds the filter for the Worker.

## Gaps

- No events is `no_rows`, not zero, because logging may be off or sampled.
- One page, one level or a later page makes the counts a lower bound, `truncated`.
- The newest 5 minutes are `settling`, for logs and security events.
- Worker logs are kept for up to 7 days, less on some plans. Older windows send no request and are `retention`.
- Events of another Worker or another time are withheld and counted in `withheld`.
- A build without a readable log still has its result and commit. `log.gap` says why the log is missing.

## Permission evidence

Same sources and date as in [metrics](../metrics/README.md). All disabled.

| Operation             | Candidate                  | Evidence                                                                               |
| --------------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| Telemetry query       | Workers Observability Read | Conflict: the published schema lists read groups, the connected schema asks for Write. |
| Builds and build logs | Workers CI Read            | Conflict: the schema names it, the guide asks for a user token with Edit.              |
| Security events       | Analytics Read             | Named in the docs. They disagree about Free zones.                                     |

`inspectBuild` covers Workers Builds. Pages builds that run in CI come from CI receipts instead, see [incidents](../incidents/README.md).

`SECURITY_ENTRIES` goes into the `extra` list of `createManifest`. Worker logs use the shared `telemetry.events.query`, which is off until a live check. The two build reads still have their own IDs, which the shared manifest does not know, so the transport refuses them. They move to `workers.builds.*` when both are in a branch below this one.

## Recovery

`cursor_invalid`: start again without a cursor. `response_too_large`: ask for a shorter window. `forbidden`: stop, and report the gap.

```bash
node scripts/test.mjs packages/cloudflare/test/signals/logs
```
