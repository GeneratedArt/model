# Workers, builds and Pages

For [#78](https://github.com/GeneratedArt/model/issues/78). Shared rules, errors and limits are in the [graph README](../graph/README.md).

| Tool                        | Operations                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `list_workers`              | `workers.scripts.list`                                                                         |
| `get_worker`                | `workers.scripts.list`, `workers.scripts.source`                                               |
| `get_worker_configuration`  | `workers.settings.get`, `workers.schedules.get`, `workers.routes.list`, `workers.domains.list` |
| `inspect_worker_deployment` | `workers.deployments.list`, `workers.versions.list`                                            |
| `list_worker_builds`        | `workers.builds.list`                                                                          |
| `list_pages_projects`       | `pages.projects.list`                                                                          |
| `inspect_pages_deployments` | `pages.deployments.list`                                                                       |

- Variables appear by name, secrets as a count. No value is returned. Bindings point at aliases, or say that the target is `not_granted` or `missing`.
- The newest deployment serves traffic. If its shares do not add up to 100, `traffic` is `inconsistent`.
- **The commit of a running version is always null.** The provider does not name it. A successful build does not prove what is deployed, so builds and deployments stay separate.
- Builds knows a Worker by a tag. The grant needs a `worker_build` resource with the entries `script_name` and `external_script_id`, in that order. The alias is free. Without it `list_worker_builds` answers `operation_disabled`, and `list_workers` tells whether a granted tag still matches.
- `includeSource` returns a digest and a size and never code. `workers.scripts.source` is not in the manifest, so today the source is reported missing.

```bash
node --test "packages/cloudflare/test/inventory/workers/*.test.ts"
```
