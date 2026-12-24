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

`MANIFEST.digest` changes with any detail of any operation. Results and receipts name it.

## Provider changes

```bash
node packages/cloudflare/src/core/operations/cli.ts drift path/to/openapi.json
```

This compares a newer document, read from a local file, with the pinned one. `createManifest` with the report turns every changed operation off. To accept a change, review the report, run `cli.ts pin <openapi.json> <commit>` and commit the difference. Prose, examples and vendor extensions other than permissions and plans do not count as a change.

## Operations that are off

| Operation                                 | Reason                                    |
| ----------------------------------------- | ----------------------------------------- |
| `accounts.list`                           | The provider's schema names no permission |
| `containers.applications.list`            | The same                                  |
| `r2.lifecycle.get`, `r2.lifecycle.update` | The same                                  |
| `billing.usage.get`                       | The provider deprecated it                |

The provider's schema also names no permission for the two token checks. A token can always check itself, so they are marked `anyToken`.

## Findings in the provider's schema

- Creating a deployment is documented with the schema of a stored deployment, which requires `id`, `source` and `created_on`. The manifest allows only `strategy`, `versions` and `annotations`. Whether the provider accepts that is not verified.
- DNS records can be read by page or by cursor, and a cursor is returned only if one was sent. The manifest uses pages, which also give a total.
- `workers.versions.list` and `ai_gateway.gateways.list` document no total, so only an empty page proves the end.
- Rulesets, Access and subscriptions are documented twice, once with a generic path. `overlaps` lists the other path.

## Limits

GraphQL operations are not in the OpenAPI document. [#86](https://github.com/GeneratedArt/model/issues/86) passes them to `createManifest` as `extra`, each with its fixed query text. The S3 entries were reviewed against `cloudflare/cloudflare-docs`, and drift detection does not cover them. The D1 query was run on SQLite and not on D1. R2 buckets outside the default jurisdiction are not supported. No operation was called.
