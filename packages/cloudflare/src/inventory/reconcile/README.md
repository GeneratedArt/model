# Reconciliation

Compares what the repository intends with what the provider reported. For [#82](https://github.com/GeneratedArt/model/issues/82). States and shared rules are in the [graph README](../graph/README.md).

```ts
const inventory = new Inventory({
  projectKey,
  environment,
  configured: readSource(snapshot, names),
});
const digest = await inventory.refresh(host, context);
const { compareInventory } = inventoryTools(inventory);
await compareInventory.run(host, context, { baselineRef: "source" }); // or an earlier digest
```

| Tool                   | Input                                               | Answers                           |
| ---------------------- | --------------------------------------------------- | --------------------------------- |
| `list_resources`       | `kinds`, `scopeAlias`, `filter`, `limit`, `cursor`  | nodes with their edges and issues |
| `search_resources`     | `query`, `kinds`, `limit`, `cursor`                 | the same, for matching nodes      |
| `get_resource_details` | `resourceAlias`, `kind`, `includeEdges`             | one resource, from both sides     |
| `compare_inventory`    | `baselineRef`: `source` or the digest of a snapshot | counts and up to 200 differences  |

The tools send nothing. Only `refresh` does, through the adapters. `kind` is needed when two kinds share an alias.

| Verdict    | Given when                                                               |
| ---------- | ------------------------------------------------------------------------ |
| `match`    | both sides are settled, and every field that either reports is equal     |
| `mismatch` | both sides are settled and differ in a field that both report            |
| `missing`  | only the baseline has it, and the current side was read to the end there |
| `orphaned` | only the current side has it, and the baseline would have to name it     |
| `unknown`  | anything else, with a reason                                             |

- A field that only one side reports, or that one side could not read, makes the result `unknown` with the reason `not_compared`, and is listed. If a whole tool gave no answer, its name stands there. With `source` as baseline this holds only for fields that the repository sets.
- A descriptive field that the provider left out both times does not stop a `match`. A consumer limit, a version number, or a setting such as whether a queue is paused does.
- Everything that an adapter reports becomes a field or a link. A value with parts becomes one line of text for each item.
- What an adapter withholds can change unseen. So an Access application or a Gateway rule is never a `match` with an earlier snapshot, nor is a DNS record without the time of its last change. The fields `conditions`, `settings` and `content` stand for that. Values of variables and secrets are never compared, nor is what a binding in `otherBindings` points at, such as an Analytics Engine dataset. Only a new version shows such a change. The same holds for other details of a binding, observability and tail consumers.
- A `match` covers what the adapters report. They leave out the delivery delay of a queue, the concurrency and retry delay of a consumer, the log export of an AI Gateway, the image of a container and the production branch of a Pages project. Changes there are not seen.
- A list that was cut off is unread as a whole, because part of it would look like a change.
- A resource that the grant does not cover is shown as not granted. It may be another one each time, so the field is unread.
- A value that an adapter does not recognise is unread, because two of them may differ.
- If the repository could not be read whole, `coverage.missing` says so.
- What only the provider has inside a Worker is not reported against `source`. A secret that the repository does not name still gives `match`, because no Wrangler file lists secrets.
- Two tools that give different values for one field leave it unread.
- A route is `missing` only if its Wrangler entry names a granted zone whose routes were read. Routes are compared by their whole pattern, custom domains by hostname.
- A binding whose target the caller may not see is `unknown`, never `orphaned`. So is a service binding to a Worker that has no file in the repository.
- An adapter that fails costs its own part, which is then listed in `coverage.missing`.
- Snapshots belong to one caller, project and grant revision. They end when the grant changes, and a refresh during which it changes is thrown away. An observation older than 15 minutes is `unknown`, and so is everything it did not find. When two refreshes overlap, the one that began last counts as the newest.
- Snapshots are held in memory, 20 for each caller. After a restart, refresh again.
- `release_unknown` marks every running Worker: nothing the provider returns says which commit it runs.

## Evidence

```bash
node --test "packages/cloudflare/test/inventory/reconcile/*.test.ts"
```

```bash
node packages/cloudflare/test/inventory/reconcile/measure.ts
```

`transport.test.ts` runs everything through the real transport and manifest, with synthetic HTTP. The synthetic project copies the shape of the website and has the path API → render queue → capture → R2, a pin queue without a consumer, and no release evidence. One refresh sends 47 requests. The 95th percentile of 200 runs was about 13 ms for a refresh and 10 ms for a comparison, on Node 22.24.0. That is time in our own code only.

Nothing here has talked to Cloudflare. No result says anything about the real account.

An authenticated refresh rechecks all current account grants before recording the snapshot. Conflicting relationship targets for the same binding remain `unknown` with `conflicting_relationships` and both sides' evidence. A diff never picks one association based on provider order.
