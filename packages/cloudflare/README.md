# Cloudflare connector

One shared TypeScript package for reading Cloudflare evidence and planning changes. Specified in [#53](https://github.com/GeneratedArt/model/issues/53). Nothing in it contacts Cloudflare: every port to the outside is injected, and only synthetic ones exist.

```ts
import { compileSchema, succeed, type OperationClient } from "@generatedart/cloudflare";
import { fixtureContext, FixtureDirectory } from "@generatedart/cloudflare/core/fixtures";
import { something } from "@generatedart/cloudflare/inventory/graph";
```

`@generatedart/cloudflare/<path>` is `src/<path>/index.ts`. A lane exports by adding that file. It never edits `package.json` or `src/index.ts`.

## Lanes

Each issue owns `src/<path>/` and `test/<path>/`, with its README in `src/<path>/`. See [OWNERSHIP.md](../../OWNERSHIP.md). [#66](https://github.com/GeneratedArt/model/issues/66) integrates `package.json`, `src/index.ts`, this file and the lockfile. For a new error code, resource kind, port or dependency, comment on #66 with the need and a failing example.

## Contracts v1

| Name                                                               | What it settles                                                               |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `Context`                                                          | Project, principal, environment, request and deadline. Made by the host only. |
| `ResourceRef`                                                      | A resource by alias. Provider IDs are refused.                                |
| `OperationDescriptor`                                              | One permitted operation, with its risk, scope, permissions and paging.        |
| `Outcome<T>`                                                       | What every operation returns, and where it came from.                         |
| `ConnectorError`                                                   | The only expected failure. Its code decides the outcome status.               |
| `CursorSealer`                                                     | Cursors that work only for the request, caller and grant they were made for.  |
| `compileSchema`                                                    | A strict JSON Schema check. Open objects do not compile.                      |
| `HttpPort`, `Clock`                                                | Network and time.                                                             |
| `AliasDirectory`, `Authorizer`, `ApprovalGate`, `CredentialBroker` | Identity, for #67, #72 and #74.                                               |
| `GrantDirectory`                                                   | An `AliasDirectory` that can also list what is granted and find it by name.   |
| `AuditSink`                                                        | Receipts, for #75.                                                            |
| `OperationClient`                                                  | The only way to read from the provider, from #76.                             |

### Status

| Status        | Meaning                                                                   | Data |
| ------------- | ------------------------------------------------------------------------- | ---- |
| `ok`          | Everything asked for is there.                                            | yes  |
| `partial`     | Something is missing, and `coverage.missing` says what.                   | yes  |
| `denied`      | Refused by policy here, or by the provider with 401 or 403.               | no   |
| `unavailable` | Not answered. It says nothing about the resource.                         | no   |
| `failed`      | Answered or stopped with an error.                                        | no   |
| `unknown`     | A change may have happened. Read the provider before doing anything else. | no   |

An unknown count is `null`, never zero. Synthetic results carry `evidenceClass: "synthetic"`.

### Rules for lanes

- Take the `Context` as its own argument and pass it through `requireContext`. Never read project, principal, environment or approval from tool arguments.
- Tool arguments name resources with aliases. No URL, SQL, shell command, provider ID or credential is an argument.
- Return an `Outcome`. Build it with `succeed`, `partial` or `fail`, which refuse contradictions.
- A `ConnectorError` reason names a rule or a location. It never holds input or a provider message.
- Risk follows the purpose of an operation. A read that needs POST is `READ`. `DEV_WRITE` needs an operator's approval, `HIGH` and `DESTRUCTIVE` the owner's.

The version in every `Outcome` covers all of these shapes. They change together.

```bash
node --test "packages/cloudflare/test/core/contracts/*.test.ts"
```

## Fixtures

`core/fixtures` has a virtual clock and in-memory ports, enough to start any lane. The scripted provider with its fault paths belongs to [#71](https://github.com/GeneratedArt/model/issues/71).

Why TypeScript and direct REST: [docs/architecture.md](docs/architecture.md).

## Interface handoff

The existing contracts remain the integration surface for discovery, signals,
and supervision. Build calls with the host-issued `Context` and scoped
`ResourceRef`, pass them through `Registry` and the operation client, and
keep raw responses, broker leases and activity receipts in trusted code.
`compileSchema` returns the exact plain JSON snapshot it validated.

Build the manifest from reviewed REST operations and, for the GraphQL or R2
metadata extensions, supply `REVIEWED_TRANSPORTS` to `createManifest`.
`transportDrift` exposes the comparison and disables a mismatch when applied
to the manifest. The [synthetic provider](src/qualification/mock/README.md)
and [independent contract suite](src/qualification/contracts/README.md)
remain the test interfaces for all lanes. The R2 signer for a real account
and live permission evidence remain outside this fixture implementation.
