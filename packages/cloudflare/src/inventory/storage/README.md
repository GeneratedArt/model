# D1, R2, KV, Queues and Durable Objects

For [#79](https://github.com/GeneratedArt/model/issues/79). Shared rules, errors and limits are in the [graph README](../graph/README.md).

| Tool                     | Operations                            |
| ------------------------ | ------------------------------------- |
| `list_d1_databases`      | `d1.databases.list`                   |
| `inspect_d1_database`    | `d1.databases.get`                    |
| `inspect_d1_schema`      | `d1.schema.inspect`                   |
| `list_r2_buckets`        | `r2.buckets.list`                     |
| `inspect_r2_bucket`      | `r2.buckets.get`, `r2.objects.list`   |
| `list_kv_namespaces`     | `kv.namespaces.list`                  |
| `inspect_queue`          | `queues.get`, `queues.consumers.list` |
| `inspect_durable_object` | `durable_objects.namespaces.list`     |

- No tool returns rows, object names, KV keys or values, or messages.
- The D1 schema comes from the one fixed query in the manifest. No tool takes SQL. A table or column with an unusual name is reported missing without the name. The query stops at 2000 rows and the tool says so.
- `inspect_r2_bucket` counts objects only below a granted folder. The grant names each folder in its own entry next to the bucket's ID: `object_prefix`, or `object_prefix_` and more letters. `captures` there means `captures/` and everything below it. Each answer covers one page.
- For a queue, `consumers: null` with state `unknown` means they could not be read. An empty list with state `none` means there are none.
- Not done: comparing the D1 schema with the repository's migrations.

```bash
node --test "packages/cloudflare/test/inventory/storage/*.test.ts"
```
