<!-- checked 2026-12-24 -->

# Known risks and missing permissions

"Seen in" says how we know it. Nothing here was tried on a real account.

## Risks

| Risk                                                                               | What to do                                                              | Seen in                                                                                     | Date       |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------- |
| No operation was ever run against a real account                                   | Nothing live before a [certification](forms.md#request-a-certification) | This repository                                                                             | 2026-12-24 |
| The verify call for a token does not list its permissions                          | Compare by hand, record who and when                                    | [Broker](../../identity/broker/README.md)                                                   | 2026-12-24 |
| Somebody else can change a resource between the last check and the request         | One person changes a resource at a time. Compare afterwards             | [Planner](../../change/planner/README.md)                                                   | 2026-12-24 |
| A change that shows only after five minutes without an answer counts as never made | For KV and queues read again later                                      | [Recovery tests](../../qualification/recovery/README.md)                                    | 2026-12-24 |
| A plan that stays `unknown` cannot be closed by hand                               | Escalate                                                                | [Planner](../../change/planner/README.md)                                                   | 2026-12-24 |
| Rolling a Worker back leaves its data as it is                                     | Restore point before the change                                         | [Cloudflare](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) | 2026-12-24 |
| A D1 restore overwrites the database where it is                                   | Save the present restore point first                                    | [Cloudflare](https://developers.cloudflare.com/d1/reference/time-travel/)                   | 2026-12-24 |
| The request limit is shared with people and scripts of the same user               | A user or account token for the connector alone                         | [Cloudflare](https://developers.cloudflare.com/fundamentals/api/reference/limits/)          | 2026-12-24 |
| The log can lose its end without notice                                            | Keep the checkpoint somewhere else                                      | [Activity log](../../identity/audit/README.md)                                              | 2026-12-24 |
| There is no single stop for approvals, grants and tokens together                  | [Emergency stop](changes.md#emergency-stop), in that order              | Exercise `emergency-stop`                                                                   | 2026-12-24 |
| Who is on duty and who owns a project is not written down                          | The owner writes it down in private before anything goes live           | This page                                                                                   | 2026-12-24 |

## Operations that are off

The test compares this table with the manifest.

| Operation                      | Why                                               | What would change it                                                    |
| ------------------------------ | ------------------------------------------------- | ----------------------------------------------------------------------- |
| `accounts.list`                | The provider's schema names no permission         | A documented permission, confirmed in a real read that the owner allows |
| `containers.applications.list` | The same                                          | The same                                                                |
| `r2.lifecycle.get`             | The same                                          | The same                                                                |
| `r2.lifecycle.update`          | The same                                          | The same, and an approved development trial                             |
| `billing.usage.get`            | The provider has deprecated it                    | A successor in the provider's schema                                    |
| `telemetry.events.query`       | The provider's sources name different permissions | The provider names one, or a real read with each that the owner allows  |
| `workers.builds.get`           | The same                                          | The same                                                                |
| `workers.builds.list`          | The same                                          | The same                                                                |
| `workers.builds.logs.list`     | The same                                          | The same                                                                |

## Permissions that are open

| Question                                                                                                 | Why it matters                                            | Who can settle it              |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------ |
| Is the narrowest permission that the schema names really enough?                                         | It decides on every read-only token                       | An owner, with a certification |
| Which plan does each product need? The schema names plans for some operations only                       | An answer could be `forbidden` where it is `not_entitled` | The same                       |
| Two R2 operations accept permissions with a technical name, such as "com.cloudflare.edge.r2.bucket.read" | It is not clear how a token gets one                      | The provider's documentation   |
