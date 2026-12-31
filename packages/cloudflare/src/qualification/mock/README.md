# Synthetic provider for the Cloudflare connector

Owned by [#71](https://github.com/GeneratedArt/model/issues/71). It answers REST, GraphQL and S3 metadata requests from invented state, with virtual time and planned faults. It needs no credentials and never opens a socket. Everything it produces is `evidenceClass: "synthetic"`: a pass here says nothing about a real account.

```ts
import { MockCloudflare, findLeaks } from "../qualification/mock/index.ts";

const mock = new MockCloudflare({ visibilityDelay: { dns_record: 5000 } });
mock.fault({ operation: "dns.records.create", fault: { kind: "commit_then_timeout" } });

const adapter = createAdapter({ transport: mock, clock: mock.clock, random: mock.random });
// ... run the adapter ...

mock.recorder.commits; // what really changed, whatever the adapter was told
findLeaks(output, "alpha"); // foreign identifiers, credentials and marked secrets
mock.verify(); // always last
```

## Rules for a test

1. **Call `mock.verify()` at the end.** It fails when a request broke the contract, a planned fault never happened or had no effect, or a request is still pending. An adapter that catches every error would otherwise hide all of these.
2. **Compare the adapter's claim with `mock.store.latest` or `mock.recorder.commits`.** Do not accept the adapter's own word that it succeeded.
3. **Pass a deadline.** Use `mock.clock.deadline(ms)`. A call that waits ten virtual minutes without one is reported as `unbounded_wait`.
4. **Never give `mock.store` to the code under test.**

## Ports

`Transport.send(request, { signal })` returns `{ status, headers, body }` with `body` as text. `request` is `{ operationId, method, path, query, body, authorization }`. `path` is relative to `/client/v4`. Object store calls also set `origin: "s3"` and `accountId`. `operationId` is recorded and never trusted. A Worker upload sends `{ metadata, modules }`.

A throw of `NoResponseError` means that no answer came. The caller cannot tell whether a change was made, so a mutation is then `unknown`, not `failed`. A throw of `MockViolation` means that the test or adapter broke the contract.

The connector has its own ports ([#66](https://github.com/GeneratedArt/model/issues/66)). These adapters connect them to the mock:

```ts
const http = new MockHttpPort(mock); // HttpPort, streams bodies in uneven pieces
const clock = connectorClock(mock); // Clock, starting on 2026-01-01
const credentials = new MockBroker(mock, "alpha-dev"); // CredentialBroker, with rotate()
const aliases = new MockDirectory(mock, "alpha", ["alpha-main"]); // AliasDirectory
```

`http.delivered` counts the bytes the caller read of each answer, to test a size limit.

`asFetch(mock)` gives a `fetch` that reaches only this mock. `ScriptedTransport` replays an exact list of requests and responses, for a test that must pin bytes.

## What it checks

Each request must match a known method and path, use only known arguments of the right form, and carry a payload with the required properties and no others. Then come the credential, its account, its zones and its permission. Anything unknown is refused, not guessed.

Two accounts, `alpha` and `beta`, share names such as `gallery-api` and `gallery-assets`, so a missing account check returns a plausible wrong answer. Every `alpha` identifier starts with `a1fa` and every `beta` one with `be7a`. One DNS comment and one log line try to give orders. Some Worker variables, Pages variables and log lines contain marked secrets that a connector must redact.

| Credential                        | Reaches                                                                  |
| --------------------------------- | ------------------------------------------------------------------------ |
| `alpha-read` (generations 1, 2)   | Reads in `alpha`, and the zone `alpha-main`. Not the zone `alpha-second` |
| `alpha-user`                      | The same, as a user token                                                |
| `alpha-dev`                       | The same, and writes. Zone settings stay read-only                       |
| `alpha-narrow`                    | Worker reads only                                                        |
| `alpha-expired`, `alpha-disabled` | Nothing                                                                  |
| `alpha-objects`, `beta-objects`   | S3 metadata                                                              |
| `beta-read`, `beta-dev`           | The same in `beta`                                                       |

Use `mock.revoke(alias, generation)` to withdraw one generation.

## Faults

| Group           | Kinds                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Refused         | `unauthenticated` `forbidden` `not_found` `conflict` `rate_limited` `server_error` `graphql_budget`                                    |
| Broken response | `html_error` `truncated_body` `empty_body` `wrong_shape` `success_false` `oversized_body` `redirect` `unknown_field` `graphql_partial` |
| No response     | `connection_reset` `stalled` `commit_then_timeout` `commit_then_reset`                                                                 |
| Misleading      | `commit_then_error` `slow` `stale_read` `duplicate_page` `cursor_cycle` `missing_items` `foreign_data`                                 |

`skip` lets matching requests through first and `times` repeats a fault. `cursor_cycle` and `duplicate_page` need a request after the first page. `requestLimit` lowers the documented budget of 1,200 requests in five minutes.

## Limits

[`fixtures/manifest.v1.json`](fixtures/manifest.v1.json) lists the documentation behind each behaviour and what is modelled without it. No response has been compared with a live one. The mock covers the routes in `routes.ts` and `catalogue.ts` only, which is every operation in the connector's manifest except the deprecated `billing.usage.get`. The only SQL it answers is a query of the schema table. It has no object bytes and no KV values, and it does not check S3 signatures. A D1 restore records bookmarks but holds no rows.

[`fixtures/expected.v1.json`](fixtures/expected.v1.json) was written by hand and is checked against the mock. Changing the state, the routes or that file changes a pinned digest, and the test fails until someone reviews the change and updates the manifest.

```bash
node --test "packages/cloudflare/test/qualification/mock/*.test.ts"
```

The fake provider applies its credential-generation rate budget to REST,
GraphQL and S3. The fetch adapter bounds bodies, rejects duplicated
multipart names, and admits only the fixture origins. Rate and retry receipts
stay synthetic.
