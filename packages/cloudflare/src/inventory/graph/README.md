# Infrastructure graph

What the project's Cloudflare setup should be, what the provider reported, and what nobody knows. For [#68](https://github.com/GeneratedArt/model/issues/68). It also holds what all inventory adapters share.

```bash
node packages/cloudflare/src/inventory/graph/cli.ts <website checkout> <commit SHA> [wrangler environment]
```

This reads committed files with Git, contacts nothing and prints the configured graph.

## Nodes and edges

| State         | Meaning                                                                      |
| ------------- | ---------------------------------------------------------------------------- |
| `configured`  | A committed file says so. It says nothing about what is deployed.            |
| `observed`    | The provider said so, at `observedAt`.                                       |
| `unavailable` | We asked and got no usable answer. `reason` has the error code.              |
| `unknown`     | The evidence does not decide: a placeholder, a conflict, an old observation. |

Source and provider are kept as separate nodes with the same key. Neither fills gaps in the other. A key is `<scope>/<kind>/<alias>` for a granted resource and `~/<kind>/<name>` for one that has no grant or no identity of its own.

`buildGraph` lowers a claim and never raises one. Two statements that contradict each other, an observation older than `maxAgeMs`, and an edge with an unsettled end all become `unknown`. The digest leaves out times and request IDs, so equal facts have equal digests.

`readSource` reads `wrangler.jsonc`, `workers/*/wrangler.toml`, the app configuration and the D1 sync script. A file it cannot read is an issue in the graph. A placeholder ID is never an identity. If the directory cannot tell which resource a name means, the graph has the issue `name_unresolved` and counts as incomplete. A Worker that is only called, and has no file here, is `unknown` with the reason `not_declared`. A queue that no file consumes gets an `unconfirmed-consumer` node, because its consumer may live elsewhere.

## Adapters

`defineTool` builds every tool: it checks the caller and the input, asks policy, reads, asks policy again about everything it read, and checks the output against a closed schema. Schemas are on each tool as `inputSchema` and `outputSchema`.

- Operations come from the [manifest](../../core/operations/README.md). `proposedRead` describes one that a tool needs and the manifest lacks. It cannot run.
- Lists start from the grant. Resources without one are dropped unread and never counted. Reading stops when nothing granted is left to find.
- A granted resource counts as absent only if the provider's list was read to its end and every item in it had an ID.
- A failed part is named in `coverage.missing` and makes the answer `partial`. If every part fails, the answer is the first error.
- At most 100 items a call, 25 by default, and 10 reads of the transport. The rest needs the cursor, which works for the same caller, query and grant.

`InventoryHost` needs a directory with two methods beyond `AliasDirectory`: `granted`, which lists the caller's references, and `aliasOfName`, for places where the provider gives a name and no ID. That one throws `operation_disabled` when it cannot tell, because null means that the resource is not granted.

## Limits

- The number of requests can hint that an account holds much more than was granted.
- A binding to something that is not granted shows as `not_granted` in a Worker's configuration, without its name.
- The TOML reader covers what Wrangler files use and refuses the rest. `bench/operations` in [#65](https://github.com/GeneratedArt/model/pull/65) has its own copy until one of them can be shared.

## Errors and recovery

Errors are the shared connector codes. `policy_denied` is the same for a missing and a hidden resource. After `cursor_invalid` start the list again. After `rate_limited` wait for `retryAfterMs`. The transport does all retries.

## Tests

```bash
node --test "packages/cloudflare/test/inventory/graph/*.test.ts"
```

Against the website at `363e142fb9f636478761e80d94e6dfe752e98159`, the default environment gives 23 nodes, 22 edges and 4 issues: nobody confirmed to read `ipfs-pin-jobs`, nobody reading the dead letter queue, a sync job that takes its database from the environment, and an app without a deployment configuration. Graph digest: `sha256:6694c9fe506b0bc07f95a055dd3adc44b41099f9c111d8db29905d30f69daf2f`.

Inventory reads compare the provider's recorded operation and descriptor version with the request and verify any echoed account and zone against the scoped target. A changed policy or grant prevents release. Row continuations bind a split page to its content. A refreshed list is required after a page changes or an old cursor version is rejected. Identity-tracked lists report a partial result when their bounded history cannot safely continue.
