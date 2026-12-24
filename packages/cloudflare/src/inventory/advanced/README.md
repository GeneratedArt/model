# Vectorize, Workers AI, AI Gateway, Workflows and Containers

For [#80](https://github.com/GeneratedArt/model/issues/80). Shared rules, errors and limits are in the [graph README](../graph/README.md).

| Tool                     | Operation                      | Today                                                 |
| ------------------------ | ------------------------------ | ----------------------------------------------------- |
| `list_vectorize_indexes` | `vectorize.indexes.list`       | in the manifest                                       |
| `list_ai_gateways`       | `ai_gateway.gateways.list`     | in the manifest                                       |
| `list_workflows`         | `workflows.list`               | in the manifest                                       |
| `list_containers`        | `containers.applications.list` | off, the provider's schema names no permission        |
| `list_workers_ai_models` | `ai.models.search`             | not in the manifest, needs `Workers AI Metadata Read` |

- Nothing here runs a model, a query or a workflow.
- Gateway credentials, log targets, container images and environment variables are never returned.
- A model whose name does not look like `@vendor/group/name` is left out and counted as missing, because the text would go straight to an agent.
- `capabilityMatrix` turns answers into `verified`, `unavailable` or `unknown`. `unavailable` is only for a missing entitlement or an operation that is off. Any other failure is `unknown`.

```bash
node --test "packages/cloudflare/test/inventory/advanced/*.test.ts"
```
