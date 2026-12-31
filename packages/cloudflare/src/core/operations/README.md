# Operation manifest

The closed list of provider operations, for [#73](https://github.com/GeneratedArt/model/issues/73). Nothing outside it can be called.

```ts
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
const { descriptor, paging, body } = MANIFEST.get("queues.list");
```

An entry joins two things:

- [`selection.ts`](selection.ts): what a reviewer decided. Which method and path, what risk, which query parameters and body fields a caller may set.
- [`upstream.v1.json`](upstream.v1.json): what Cloudflare's OpenAPI document says at one commit of `cloudflare/api-schemas`. Permissions, plans, paging, field names and digests of the request and response.

If the two contradict each other, the manifest does not build. A read must have a read permission, so a write cannot be declared as one. Three reads use POST: the fixed D1 schema query, telemetry and billable usage.

`MANIFEST.digest` changes with any detail of any operation. Results name it. So do receipts, with the version of the operation. A receipt about reading back names the manifest of the program that read, which can be newer than the one the plan names. If that manifest does not have the operation any more, the digest is `null` and the version is 1. That number then means nothing. The intent of the same change has the right one.

## Provider changes

```bash
node packages/cloudflare/src/core/operations/cli.ts drift path/to/openapi.json
```

This compares a newer document, read from a local file, with the pinned one. `createManifest` with the report turns every changed operation off. To accept a change, review the report, run `cli.ts pin <openapi.json> <commit>` and commit the difference. Prose, examples and vendor extensions other than permissions and plans do not count as a change.

## Inventory

```bash
node packages/cloudflare/src/core/operations/cli.ts inventory
```

This prints every operation as JSON, with its risk, permissions, revision, the reason if it is off, and the tools that name it. For every tool it lists the operations that are off or that the manifest does not have. Two GraphQL names are missing, and four tools use them: [`operations.test.ts`](../../../test/core/operations/operations.test.ts) lists them, so a new gap fails.

## The official SDK

There is no SDK adapter. [The architecture](../../../docs/architecture.md) says why, and the SDK stays a reference. Its coverage was compared with this manifest from its source text, without running it:

```bash
node packages/cloudflare/src/core/operations/cli.ts sdk path/to/cloudflare/src/resources
```

`cloudflare` 7.5.0 has a method for 93 of the 98 REST operations. It has none for `billing.usage.get`, `billing.usage.query`, `workers.builds.get`, `workers.builds.list` and `workers.builds.logs.list`, which the pinned OpenAPI document describes. The comparison covers method and path, not fields.

## Operations that are off

| Operation                                    | Reason                                                                                                                        |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `accounts.list`                              | The provider's schema names no permission                                                                                     |
| `containers.applications.list`               | The same                                                                                                                      |
| `r2.lifecycle.get`, `r2.lifecycle.update`    | The same                                                                                                                      |
| `billing.usage.get`                          | The provider deprecated it                                                                                                    |
| `telemetry.events.query`, `workers.builds.*` | Issues #85 and #86 ask for it: the schema and the documentation name different permissions. A live check must settle it first |

The provider's schema also names no permission for the two token checks. A token can always check itself, so they are marked `anyToken`.

## Telemetry belongs to one Worker

The provider answers a telemetry query for the whole account. Its target here is a Worker, so that a grant can name one, and `confine` says how the transport keeps the query to it: the filters on `dataset` and `$metadata.service` that [Cloudflare asks for](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/observability/) to keep tenants apart. Traces are refused, because they show other Workers too. `dry` is always sent, or the provider would store the results.

## Findings in the provider's schema

- Creating a deployment is documented with the schema of a stored deployment, which requires `id`, `source` and `created_on`. The manifest allows only `strategy`, `versions` and `annotations`. Whether the provider accepts that is not verified.
- DNS records can be read by page or by cursor, and a cursor is returned only if one was sent. The manifest uses pages, which also give a total.
- `workers.versions.list` and `ai_gateway.gateways.list` document no total, so only an empty page proves the end.
- Eleven selected operations have `x-fern-availability: deprecated` but not the standard `deprecated: true`, which is what the pin records. They are eight for Worker scripts, their settings and versions, and three for Access policies. Their descriptions name no replacement, so they stay on. Before a live use, check them again.
- `workers.settings.update` takes `settings`, and the provider would also accept bindings and Durable Object migrations inside it. The manifest limits only the top level of a body. The one kind of change that uses it, `worker.configure`, sends log settings only, and an approval is bound to those bytes.
- Rulesets, Access and subscriptions are documented twice, once with a generic path. `overlaps` lists the other path.

## Limits

GraphQL operations are not in the OpenAPI document. [#86](https://github.com/GeneratedArt/model/issues/86) passes them to `createManifest` as `extra`, each with its fixed query text. The S3 entries were reviewed against `cloudflare/cloudflare-docs`, and the REST OpenAPI drift check covers a separate surface from their transport pin. The D1 query was run on SQLite and not on D1. R2 buckets outside the default jurisdiction are not supported. No operation was called.

## Tests

```bash
node --test "packages/cloudflare/test/core/operations/*.test.ts"
```

## GraphQL and R2 metadata pins

`REVIEWED_TRANSPORTS` records the exact extra-operation contracts from the
reviewed repository baseline. Supply it as `createManifest`'s
`transportPin` alongside the existing `extra` list. Hashes bind the
document, variable or query schema, method, scope, permissions, entitlement,
and paging. A missing pin or changed entry is reported and the corresponding
registered capability is disabled. Pins do not supply previously missing
permissions. The default S3 metadata registry uses the committed pin;
GraphQL hosts can opt into it without changing their transport port.

Build the pinned view from a trusted copy of the expected contracts. Keep
the expected pin separate from any candidate document under review. Existing
REST OpenAPI drift keeps its own report. The live permission and entitlement
checks for disabled operations remain open.
