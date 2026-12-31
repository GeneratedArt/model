# Tool registry

Owned by [#69](https://github.com/GeneratedArt/model/issues/69). Says which tools an agent can see, checks every call, and turns outcomes into MCP results. It sends nothing itself.

```ts
import { CATALOGUE, dispatch, manifestView, Registry } from "@generatedart/cloudflare/mcp/registry";

const registry = new Registry(CATALOGUE, manifestView(MANIFEST));
registry.discover(grant, "development", clock.now()); // MCP tools/list
await dispatch(
  { registry, clock, evidenceClass, grant, authorize, adapterFor },
  context,
  call,
  signal,
);
```

## A tool

| Field                              | Rule                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `id`, `version`                    | A short lower-case name and a counting number that rises with every change                        |
| `inputSchema`, `outputSchema`      | Closed at every depth, with every text, list and input number bounded                             |
| `transportOpIds`, `localAlgorithm` | The provider operations it may cause, or the name of a local algorithm. Never both, never neither |
| `risk`                             | At least that of every operation behind it. A tool marked `READ` that maps to a change is refused |
| `approvalClass`                    | Follows from the risk                                                                             |
| `enabled`                          | `false` withdraws the tool. `true` enables nothing by itself                                      |

No input may name a credential, a role, a project, a principal, an environment, an approval, a URL, a command, SQL or a provider ID. A field ending in `Alias` takes an alias, and one ending in `Ref` an opaque reference. Exactly the writes take `planRef` and `approvalRef`, which the server looks up.

There is no tool that forwards a search, a request or code.

## Whether a tool can be used

`Registry.availability` is the one answer, and discovery and dispatch both ask it. What is not listed cannot be called by name.

| Reason                                              | Meaning                                                      |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `not_granted`, `grant_expired`, `wrong_environment` | The project's grant does not cover it                        |
| `withdrawn`                                         | Its owner turned it off                                      |
| `operation_missing`, `operation_disabled`           | The manifest does not have an operation behind it, or not on |

`capabilities` gives the granted tools with these reasons. `revision` changes with any descriptor or with the manifest. Approvals and scorecards are bound to it, and a caller can send the one it listed.

## Order of a call

1. The context was made by the host, the tool exists, the grant covers it now, and it has an adapter.
2. The arguments fit the schema.
3. Policy allows this call with these aliases. A throw is a denial.
4. The grant did not change while policy decided, and policy decided on this grant.
5. The adapter runs.
6. Grant and policy are asked again. A permission lost meanwhile withholds the answer.
7. The answer fits the envelope and the tool's schema, is at most 256 KiB, and holds nothing that looks like a secret. Provider IDs are replaced and counted. If a read then no longer fits the schema, because a host name held such an ID, the entry is left out of `items`. The answer is `partial` and names `entries: identifier_in_name`. No other list gets shorter, so a plan never loses a step.

A call stopped in steps 1 to 4 sends nothing. For a write, any doubt after step 5 is reported as `unknown`, with `retry: "after_reading"`.

`error.reason` and `coverage.missing` hold names, places and status codes only. An adapter's sentence becomes `withheld`, because nobody can tell a harmless one from an instruction by its form. `producers: the provider listed only some` becomes `producers`.

`error.reason` is otherwise the rule that stopped the call. `DispatchResult` has the rest for the private receipt, such as the reason policy gave.

## Catalogue

60 tools for the operations named in issues #68 to #94, all with synthetic tests only. None works in a live system: that needs the reviewed operation in the manifest ([#73](https://github.com/GeneratedArt/model/issues/73)), an adapter and a grant. The lanes own the meaning of their tools, so a lane that needs another shape asks #69 to change the entry.

[`fixtures/catalogue.json`](../../../test/mcp/registry/fixtures/catalogue.json) in the tests records each tool's version and digest. After a change, raise the version and run:

```bash
node packages/cloudflare/test/mcp/registry/snapshot.ts
```

It refuses a tool that changed and kept its version.

## Limits

- The search for secrets knows some common forms. Adapters must leave secrets out themselves.
- `authorize` decides about a tool. Each provider request is decided again by the transport.
- Aborting the signal ends a call at once, but an adapter that ignores it keeps running. Its answer is discarded.
- Matched with the first manifest of #73 at `94d177f`, these tools stay unavailable. The manifest has no operation yet for `list_workers_ai_models`, `query_worker_analytics`, `inspect_service_health`, `inspect_security_events` and `query_security_events`. It has turned off the one behind `list_accounts`, `get_account`, `list_containers`, `inspect_usage` and `inspect_billing`.

A provider-backed call keeps its admitted grant and policy revision through
release. Results fetched under an earlier grant are withheld after renewal.
The reviewed local security-findings list preserves its existing partial
response when it has re-filtered its own rows under narrower grants, recorded
the removal, and made no provider request. The final release also checks the
current policy and grant.
