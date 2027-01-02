# Local MCP server

Owned by [#95](https://github.com/GeneratedArt/model/issues/95). Offers the tools of the [registry](../registry/README.md) to one local client over standard input and output. There is no HTTP server and no option to start one.

```bash
node packages/cloudflare/src/mcp/server/synthetic.ts atlas
```

This starts a complete server over made-up data. `atlas` and `borealis` are its two projects. It reads no credential and no environment variable. There is no live server yet: that needs the transport (#76), grants (#67), policy (#74), receipts (#75) and the review in #105.

## Connected to the other parts

`connectorPorts({ identity, http, clock, log })` puts the connector on the [grants, policy, broker and receipts](../../identity/policy/README.md), the [transport](../../core/transport/README.md) and the [inventory](../../inventory/graph/README.md). It has no parameter for a credential. The vault is given to `createIdentity` and never to this package.

- An inventory tool brings its own schemas and operations. Its risk, scope and approval stay as the catalogue has them. A list is returned as `items`, because MCP wants an object.
- Policy is asked for the tool, then for each operation, then again by the broker before it signs. A grant names tools and operations separately, and both are needed.
- `list_worker_builds` is off, because nobody has settled yet which permission it needs. `inspect_r2_bucket` describes a bucket, but not the objects of a folder: they need S3, which the broker does not sign.
- The policy of #74 refuses a provider that is not synthetic, so this cannot reach Cloudflare today.
- A tool is not offered while all its operations are missing from the manifest or disabled.
- Cloudflare gives a queue binding or a dead-letter queue by name. If a granted resource of that kind has no name in the resource map, or two have the same, nobody can say whether it is granted. That part is left out, and the outcome is `partial` and names it.
- `verify_remediation` and carrying out a change have no adapter here yet and are not offered. Neither is `deploy_configuration`: the catalogue promises a plan, but a configuration alone has no built Worker. `deploy_worker` plans a release that was built and registered.

### Metrics, logs, cost and incidents

The eleven tools of #85, #86, #87 and #91 are connected in the same way. The registry gets a stricter form of their schemas, with an end to each text and list.

| Tool                                         | Today                                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `query_queue_metrics`                        | The present backlog and the oldest message work. The series over time wait like the metrics of a Worker       |
| `inspect_service_health`                     | The health checks of a zone work. The rest waits for the permission of the metric queries                     |
| `create_incident_report`, `inspect_incident` | They work on CI receipts and on what the tools above can read. What is missing is named                       |
| `inspect_usage`, `inspect_billing`           | They work. In a shared account only granted zones appear, and the cost is refused                             |
| Both for security events                     | Not offered until somebody has checked the permission. With the operations on, they pass the broker in a test |
| `get_worker_logs`, `query_logs`              | The same                                                                                                      |
| `query_worker_analytics`                     | The same. The grant also needs the account itself (`accountTarget`), because the limits are about it          |

- `systemOf` says which Workers, queues and CI receipts belong to a system. Without it an incident report is refused.
- A zone is its own scope, so the tools for a zone take its alias as `scopeAlias` too.
- `ownsAccount` says whether an account is the project's alone. Without it every account counts as shared.
- Reports live in the memory of one process. Each caller opens only its own, and only until its grant changes.

### Plans of changes

With `changes: { kinds, journal }` the host offers six tools on top of the [change planner](../../change/planner/README.md). They read and plan. **None of them approves or carries out anything.**

| Tool                                                     | What it does                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `get_change_baseline`                                    | Reads the state that a change would start from, and gives it a reference              |
| `configure_resource`, `deploy_worker`, `rollback_worker` | Plan one change from that reference. If the state is another one by then, they refuse |
| `plan_recovery`                                          | Plans how to undo a finished or stopped plan                                          |
| `get_change_plan`                                        | Reads a stored plan and how far it is                                                 |

- `kinds` come from `workerKinds`, `networkKinds` and `storageKinds`. A kind that the host left out is refused. Creating or deleting a Worker, database, bucket, namespace or queue has no tool, even if the host gives the kind.
- `configure_resource` does create DNS records, routes, domains and queue consumers, and `r2.lifecycle` can plan a rule that deletes objects. The risk of the plan says so. For now `r2.lifecycle` always ends in `operation_disabled`, because the manifest knows no permission for its read.
- `configure_resource` never uploads a Worker or moves its traffic, so a grant for one tool does not cover the other.
- The caller's grant needs the operation `change.plan` and each operation that a plan reads. `createIdentity` needs `PLAN_OPERATION` among its `localOperations`. The planner asks policy.
- Whoever made a plan sees all of it while their grant is the same. Anybody else, such as a person who has to decide, sees a step only if their own grant leads to everything it names and lets them read it. Otherwise it says `(not granted)`, `(could not be read)` if the provider did not answer, or `(not found)` if something is gone or has no name for the reader. The state before is `(not confirmed)` if it is another one now and the step has no way back. Then the outcome is `partial`. What the plan affects and its notes are shown only if every step is. A version that an earlier step uploads counts as seen with that step. All this takes some reads, one for each thing.
- If the grant changes while a plan is read, the answer is `policy_denied`.
- A note is shown to others only if their own reading leads to the same note. So they are missing once the plan was carried out. The notes of a recovery are shown to whoever may see all its steps.
- `planIsCurrent` of `createIdentity` has to ask a planner over the same journal and the same kinds.
- The planner names plans by hexadecimal digits, which look like an ID of the provider. The tools write the same bytes in other letters: `planRefFor` gives the name of a plan and `artifactRefFor` that of a release. A person approves the digest, and that is the same everywhere.
- Each value and each item of a list has its own row, also those that stay. A text of more than 200 characters is cut and ends with its length and a part of its digest. The outcome is then `partial` and names the part.
- `(none)` means that there is no value. A text that looks like another value, such as `"1"` or `"null"`, is in quotes. An item of a list has its new place, and one that leaves has its old place.
- IDs and secrets are looked for before the cut, and a value together with its name. Characters that nobody sees, and the backslash, are written as `\u{...}`.
- A plan can hold names and values that somebody typed at the provider, such as the prefix of a lifecycle rule. They are data.
- A plan that was cancelled at the last moment can still be stored. Nobody has approved it, and it ends after an hour.
- Plans are never deleted, and nothing limits how many a caller makes. A plan takes no lock.

## Findings

With `findings: { store }` in `HostParts`, the host offers four more tools. They work on evidence that the host has stored, and send nothing. **None of them ends a finding or changes anything.**

| Tool                           | What it does                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `inspect_security_findings`    | Lists the known findings of a zone or account                                    |
| `audit_security_configuration` | Compares a stored snapshot with what the project requires                        |
| `evaluate_security_snapshot`   | The same, but only with the version of the rules that the caller names           |
| `create_remediation_plan`      | Proposes a fix for an open finding that the evidence still shows. Stores nothing |

- `createIdentity` needs `INSPECT` and `EVALUATE` of `findings/engine` among its `localOperations`, and the grant needs `findings.inspect` and `findings.evaluate`.
- Without `snapshotDigest` and `profileDigest`, the store says which ones are current. The answer names both.
- The `change` of a proposal is the `change` that `configure_resource` takes, with the same `findingRef`. That tool reads the present state and makes a plan. If this host cannot plan the change, `change` is null and `unsupportedChange` names it.
- An agent sees a finding only if its grant names the resource itself. A granted zone or account is not enough, because the other tools do not show such a resource either. The outcome is then `partial` with `resources: not_granted`, and does not say how many. Another resource inside a value is shown as "(not granted)". The alias of a DNS origin stays, because it is not a resource.
- What nobody entered in the resource map can never be named to an agent, for example a DNS record that somebody added by hand. The agent only learns `resources: not_granted`. A person has to look at the store.
- An alias is unique in a resource map. If an adapter names the settings of two zones by the provider's name, only one zone can have them in the map, and the findings of the other stay hidden. An adapter that fills snapshots has to give them different aliases.
- A finding that the caller may not see is `not_found`, like one that does not exist.
- What was not read, is old or contradicts itself is a gap, and the outcome is `partial`. So is a scope that not every rule was asked about (`scope: not_checked`). Only an empty list with the outcome `ok` means that every rule of this scope looked and found nothing. With a `severity`, it means nothing of that severity or above.
- `inspect_security_findings` also needs `report` of the store: the last evaluation behind the findings. The outcome is `partial` without it, if it or one of its readings is older than a day, if it was made with other rules, if it is not about what `current` names, or if the list lacks something that it found or has only an older entry for a failure.
- `observedFrom` is the oldest reading of this scope. At most 100 findings are in a report, the worst first.
- `acceptedUntil` in a report says that somebody accepted exactly this for a time.
- The text describes weaknesses that are still there. A host must keep it private.
- Nothing fills a snapshot from the provider yet (#78, #79, #81).

## Configurations

With `configurations: { store, zones, pinned }` the host offers `validate_configuration`. It checks a registered Wrangler file with the [reviews of declared infrastructure](../../change/iac/README.md). **It runs no Wrangler, asks no provider and deploys nothing.**

- `configRef` is a name that the host registered, such as `cfg_` and at least eight letters or digits. A path or an address is refused. A file of another Worker is refused like one that does not exist.
- `result` is `valid`, `invalid` or `unknown`. A queue or a Durable Object is bound by a name that nobody can compare with the grant. So such a file is `unknown` at best, and the outcome is `partial` with `bindings: not_resolved`.
- A file that cannot be read is `invalid`, with the line and never the text.
- `invalid` does not always mean a mistake. A setting that the review does not support is an error too, such as `limits`, `assets`, `placement`, `ai`, `vectorize` or a variable that is a number.
- A name that looks like a secret says "(withheld)", and the outcome is `partial`. A short secret does not look like one, and neither does a mixed code of fewer than 24 characters without a known beginning.
- If the grant changes during the check, the answer is `policy_denied`.
- An error comes before the warnings. An ID that the grant does not know is an error, and its binding says "(not granted)".
- `createIdentity` needs `REVIEW_OPERATIONS.validate` among its `localOperations`, and the grant needs `iac.configuration.validate`.
- Exported Terraform and Pulumi plans, comparisons with what is deployed and new texts have no tool.

## In an application

```ts
import { Connector, serve } from "@generatedart/cloudflare/mcp/server";

const connector = new Connector(ports);
const outcome = await connector.invoke("get_account", { accountAlias: "main" }, context, signal);
```

`context` comes from `createContext`, called by the host. The MCP server is a front for the same `tools` and `invoke`, so nothing is allowed there that is refused here.

| Port                            | From                                 |
| ------------------------------- | ------------------------------------ |
| `registry`                      | #69, with the manifest of #73        |
| `grant`                         | #67. Read again at each check        |
| `authorize`                     | #74. Asked before and after          |
| `adapterFor`                    | The lanes, over the transport of #76 |
| `audit`                         | #75                                  |
| `clock`, `log`, `evidenceClass` | The host                             |

### Local reasoning in shadow mode

`shadowToolProposal(connector, gateway, context, question, signal)` reviews one proposal from an
approved local reasoning gateway. The host supplies the authenticated context, the task text and
any resource aliases the task needs. Only currently granted `READ` cards enter the prompt.
Provider results, grant details, credentials and approval references stay outside the prompt.
Keep the question to the authorized task and omit raw log messages and provider identifiers.

The gateway request uses the `reasoning` route, the `internal` classification and the purpose
`cloudflare-shadow`. The installed model must explicitly support this purpose and classification.
The gateway's internal classification excludes hosted inference. The current public-only
llama.cpp commissioning profile does not meet these requirements.

The reply names one offered tool with its arguments or explicitly abstains. The connector checks
the current catalogue and grant, applies the same input schema and call and release policy as MCP,
and records a redacted `tool.shadow.review_read` decision. Register `SHADOW_READ_OPERATION`
as a local origin when verifying the audit chain. The decision includes the audit event ID and
chain digest when durable, plus model identity and the catalogue digest. A successful decision
means the shadow check was admissible at review time. It issues no permission or transport
receipt. The review cannot acquire a credential, fetch provider data, apply a change or post a
GitHub issue. Ordinary supervised reads still go through the separately authorized host and
connector. Keep remediation, synthetic recovery and incident issue drafts in their existing
workflows.

## Who a client acts for

The process that starts the server fixes the project, principal and environment in `session`. It never changes. Nothing a client sends has a say: not its name, not the metadata of a request, not an argument. Two projects need two processes.

## Receipts

Each admitted or refused call leaves one event with the digest of its arguments. A write also stores its intent first, and does not run if that fails. If the final receipt fails, a read is withheld and a write is reported as `unknown`. A call that is turned away because of load or shutdown is only counted in the log.

## Limits

| What                         | Limit  | Then                                                                      |
| ---------------------------- | ------ | ------------------------------------------------------------------------- |
| One message                  | 1 MiB  | The connection ends                                                       |
| Arguments                    | 64 KiB | `invalid_input`                                                           |
| Calls at the same time       | 8      | `too_many_calls`, not queued. An adapter that ignores a stop still counts |
| One call                     | 30 s   | `deadline_exceeded`, or `unknown` for a write                             |
| Storing a receipt            | 1 s    | `audit_unavailable`                                                       |
| Waiting for calls at the end | 2 s    | Exit code 1                                                               |

A request whose ID is still in use is dropped, because an answer to it would settle the first one in the client's eyes. A cancelled request is not answered.

## Process

Standard output carries only the protocol. Anything else that writes there is dropped. Standard error has one JSON object per line with fixed event names, and never a message or an argument.

| Exit code | Meaning                                                            |
| --------- | ------------------------------------------------------------------ |
| 0         | The client closed the input, or a signal came, and all calls ended |
| 1         | A call or receipt had to be left behind                            |
| 2         | The launch was not valid. Nothing was served                       |

After a crash, start it again. It keeps nothing. Before repeating a write, look for an intent without a result in the audit log and read the provider.

## Protocol

`@modelcontextprotocol/server` 2.6.0 answers clients of the 2025 revisions and of 2026-07-28. Both are tested with the official client 2.6.0 against a real process. Lines that are not JSON-RPC are ignored.

## Tests

```bash
node scripts/test.mjs packages/cloudflare/test/mcp/server
node packages/cloudflare/test/mcp/server/measure.ts
```

The second one times 500 synthetic calls. On a 4-CPU Linux container with Node 22.24, starting took 0.7 s and a call 1.0 ms at the median and 1.4 ms at p95. It says nothing about calls to Cloudflare.
