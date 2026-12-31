# Contract tests

Owned by [#97](https://github.com/GeneratedArt/model/issues/97). Checks the connector from the outside, against the [synthetic provider](../mock/README.md). Nothing here contacts Cloudflare, so a pass says nothing about the real service.

```bash
node scripts/test.mjs packages/cloudflare/test/qualification/contracts
```

| Function              | Checks                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `compareOperations`   | Method, path, risk and paging of each operation, against a separate account of them      |
| `TRANSPORT_SCENARIOS` | Lists, faults, retries, deadlines, cursors, refusals and changes of an `OperationClient` |
| `toolMatrix`          | Each tool once with everything in order, and once for each reason to refuse it           |
| `outputFindings`      | IDs, secrets, malformed answers and hostile text on their way out                        |
| `lifecycleFindings`   | Doubt about a write, access that ends on the way, receipts, operations that are off      |
| `mcpFindings`         | Five protocol revisions, spoken as plain lines without an MCP library                    |
| `toolCoverage`        | Which tools the manifest can serve, and which it cannot                                  |

Each takes a function that builds the thing under test from its ports, and returns findings. A finding is a rule and a place. No findings means that these checks found nothing.

## Where the expectations come from

- `fixtures/operations.v1.json` takes paging from the provider's own npm client. Risk was judged by hand from the purpose of each endpoint. Neither was copied from the connector.
- `DENIALS` was written by hand from the issues that describe the policy. It does not call the policy code to learn the right answer.

## Open defects

None is known. All 11 that this suite found in the transport and the three that it found between transport, grants and log were fixed by their owners. A new one fails the test. Do not add a list of exceptions without a report to the owner.

## Limits

- `toolMatrix` uses a stand-in for policy, so it shows that the registry and server obey a refusal. That the real policy refuses rightly is checked in `access.test.ts`, for REST operations only: two projects, their accounts and zones, five states of a token and 22 wrong approvals.
- The five made-up tools, one for each risk, stand in for writes. The catalogue has one write so far.
- Provider permissions are names in a schema. Whether a token with one of them is enough was not tested.

The transport scenarios also exercise R2 metadata through the separate
synthetic provider. A continuation minted for one prefix must be refused
without a provider request when reused with another prefix. A bucket that
was not granted must likewise produce zero provider requests.
