# Tool reference

<!-- Written by test/guide/reference/write.ts from the tool descriptors. Do not edit. -->

63 tools, from the descriptors in [the registry](../../mcp/registry/README.md) and the operation manifest `sha256:55ef9ed1ffd03a5dd359302a39356780c855a5da6f7dfd48f096e702b3a3c6ed`, reviewed against [cloudflare/api-schemas](https://github.com/cloudflare/api-schemas/tree/194ec6f335455631b89ae8d33a1ceb991831076b) at `194ec6f335455631b89ae8d33a1ceb991831076b`.

**None of them runs against Cloudflare.** 7 are unavailable even with an adapter, and the table says why. All results so far are `evidenceClass: "synthetic"`.

Try one offline:

```bash
node packages/cloudflare/src/guide/reference/example.ts get_zone
```

What holds for all of them is in [Errors and answers](answers.md). A permission is a candidate from the provider's schema. Any one of those named may do.

| Tool                                                          | Risk        | Live                                                                                                      |
| ------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------- |
| [audit_security_configuration](#audit_security_configuration) | `READ`      | connected, for fixtures only                                                                              |
| [compare_inventory](#compare_inventory)                       | `READ`      | no adapter yet                                                                                            |
| [configure_resource](#configure_resource)                     | `PLAN`      | connected, for fixtures only                                                                              |
| [create_incident_report](#create_incident_report)             | `READ`      | connected, for fixtures only                                                                              |
| [create_remediation_plan](#create_remediation_plan)           | `PLAN`      | connected, for fixtures only                                                                              |
| [deploy_configuration](#deploy_configuration)                 | `PLAN`      | no adapter yet                                                                                            |
| [deploy_worker](#deploy_worker)                               | `PLAN`      | connected, for fixtures only                                                                              |
| [evaluate_security_snapshot](#evaluate_security_snapshot)     | `READ`      | connected, for fixtures only                                                                              |
| [execute_remediation](#execute_remediation)                   | `DEV_WRITE` | never: it only simulates                                                                                  |
| [get_account](#get_account)                                   | `READ`      | connected, for fixtures only                                                                              |
| [get_change_baseline](#get_change_baseline)                   | `READ`      | connected, for fixtures only                                                                              |
| [get_change_plan](#get_change_plan)                           | `READ`      | connected, for fixtures only                                                                              |
| [get_resource_details](#get_resource_details)                 | `READ`      | no adapter yet                                                                                            |
| [get_worker](#get_worker)                                     | `READ`      | connected, for fixtures only                                                                              |
| [get_worker_configuration](#get_worker_configuration)         | `READ`      | connected, for fixtures only                                                                              |
| [get_worker_logs](#get_worker_logs)                           | `READ`      | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions           |
| [get_zone](#get_zone)                                         | `READ`      | connected, for fixtures only                                                                              |
| [inspect_access_policies](#inspect_access_policies)           | `READ`      | connected, for fixtures only                                                                              |
| [inspect_api_security](#inspect_api_security)                 | `READ`      | connected, for fixtures only                                                                              |
| [inspect_billing](#inspect_billing)                           | `READ`      | connected, for fixtures only                                                                              |
| [inspect_d1_database](#inspect_d1_database)                   | `READ`      | connected, for fixtures only                                                                              |
| [inspect_d1_schema](#inspect_d1_schema)                       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_dns_record](#inspect_dns_record)                     | `READ`      | connected, for fixtures only                                                                              |
| [inspect_durable_object](#inspect_durable_object)             | `READ`      | connected, for fixtures only                                                                              |
| [inspect_incident](#inspect_incident)                         | `READ`      | connected, for fixtures only                                                                              |
| [inspect_pages_deployments](#inspect_pages_deployments)       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_queue](#inspect_queue)                               | `READ`      | connected, for fixtures only                                                                              |
| [inspect_r2_bucket](#inspect_r2_bucket)                       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_security_events](#inspect_security_events)           | `READ`      | unavailable: `signals.security_events.settings` is off: the provider schema does not name a permission    |
| [inspect_security_findings](#inspect_security_findings)       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_service_health](#inspect_service_health)             | `READ`      | connected, for fixtures only                                                                              |
| [inspect_tls_configuration](#inspect_tls_configuration)       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_usage](#inspect_usage)                               | `READ`      | connected, for fixtures only                                                                              |
| [inspect_waf_rules](#inspect_waf_rules)                       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_worker_deployment](#inspect_worker_deployment)       | `READ`      | connected, for fixtures only                                                                              |
| [inspect_zero_trust](#inspect_zero_trust)                     | `READ`      | connected, for fixtures only                                                                              |
| [list_accounts](#list_accounts)                               | `READ`      | connected, for fixtures only                                                                              |
| [list_ai_gateways](#list_ai_gateways)                         | `READ`      | connected, for fixtures only                                                                              |
| [list_audit_receipts](#list_audit_receipts)                   | `READ`      | no adapter yet                                                                                            |
| [list_capabilities](#list_capabilities)                       | `READ`      | no adapter yet                                                                                            |
| [list_containers](#list_containers)                           | `READ`      | unavailable: `containers.applications.list` is off: the provider schema names no permission               |
| [list_d1_databases](#list_d1_databases)                       | `READ`      | connected, for fixtures only                                                                              |
| [list_dns_records](#list_dns_records)                         | `READ`      | connected, for fixtures only                                                                              |
| [list_kv_namespaces](#list_kv_namespaces)                     | `READ`      | connected, for fixtures only                                                                              |
| [list_pages_projects](#list_pages_projects)                   | `READ`      | connected, for fixtures only                                                                              |
| [list_r2_buckets](#list_r2_buckets)                           | `READ`      | connected, for fixtures only                                                                              |
| [list_resources](#list_resources)                             | `READ`      | no adapter yet                                                                                            |
| [list_vectorize_indexes](#list_vectorize_indexes)             | `READ`      | connected, for fixtures only                                                                              |
| [list_worker_builds](#list_worker_builds)                     | `READ`      | unavailable: `workers.builds.list` is off: the provider's sources name different permissions              |
| [list_workers](#list_workers)                                 | `READ`      | connected, for fixtures only                                                                              |
| [list_workers_ai_models](#list_workers_ai_models)             | `READ`      | connected, for fixtures only                                                                              |
| [list_workflows](#list_workflows)                             | `READ`      | connected, for fixtures only                                                                              |
| [list_zones](#list_zones)                                     | `READ`      | connected, for fixtures only                                                                              |
| [plan_recovery](#plan_recovery)                               | `PLAN`      | connected, for fixtures only                                                                              |
| [query_logs](#query_logs)                                     | `READ`      | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions           |
| [query_queue_metrics](#query_queue_metrics)                   | `READ`      | connected, for fixtures only                                                                              |
| [query_security_events](#query_security_events)               | `READ`      | unavailable: `signals.security_events.settings` is off: the provider schema does not name a permission    |
| [query_worker_analytics](#query_worker_analytics)             | `READ`      | unavailable: `signals.worker_invocations.settings` is off: the provider schema does not name a permission |
| [rollback_worker](#rollback_worker)                           | `PLAN`      | connected, for fixtures only                                                                              |
| [search_resources](#search_resources)                         | `READ`      | no adapter yet                                                                                            |
| [submit_change_for_review](#submit_change_for_review)         | `PLAN`      | no adapter yet                                                                                            |
| [validate_configuration](#validate_configuration)             | `READ`      | connected, for fixtures only                                                                              |
| [verify_remediation](#verify_remediation)                     | `READ`      | no adapter yet                                                                                            |

## Tools

### audit_security_configuration

Compare a stored snapshot with the required profile.

|          |                                                                                                            |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                          |
| Risk     | `READ`                                                                                                     |
| Approval | none                                                                                                       |
| Scope    | project                                                                                                    |
| Live     | connected, for fixtures only                                                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                 |
| Cursor   | no                                                                                                         |
| Returns  | `ruleSetVersion`, `snapshotDigest`, `profileDigest`, `evaluatedAt`, `observedFrom`, `findings`, `coverage` |

Sends nothing. Local algorithm `findings.audit`.

| Input            | Required |
| ---------------- | -------- |
| `scopeAlias`     | yes      |
| `snapshotDigest` | no       |
| `profileDigest`  | no       |

```json
{
  "scopeAlias": "example"
}
```

### compare_inventory

Compare the current inventory with an earlier snapshot.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `added`, `removed`, `changed`, `unknown`                                   |

Sends nothing. Local algorithm `inventory.compare`.

| Input         | Required |
| ------------- | -------- |
| `baselineRef` | yes      |

```json
{
  "baselineRef": "ref_example01"
}
```

### configure_resource

Plan one typed change to a resource. Changes nothing.

|          |                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                    |
| Risk     | `PLAN`                                                                                               |
| Approval | none                                                                                                 |
| Scope    | resource                                                                                             |
| Live     | connected, for fixtures only                                                                         |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                           |
| Cursor   | no                                                                                                   |
| Returns  | `planRef`, `planDigest`, `state`, `risk`, `expiresAt`, `steps`, `affects`, `notes`, `recoveryLimits` |

Sends nothing. Local algorithm `change.plan.resource`.

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `scopeAlias`    | yes      |
| `baselineRef`   | yes      |
| `findingRef`    | no       |
| `change`        | yes      |

```json
{
  "resourceAlias": "example",
  "scopeAlias": "example",
  "baselineRef": "ref_example01",
  "change": {
    "kind": "worker.configure",
    "to": {
      "observability": false,
      "samplingRate": 1,
      "logpush": false
    }
  }
}
```

### create_incident_report

Detect incidents in a window and draft an issue. Posts nothing.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `packets`                                                                  |

Sends nothing. Local algorithm `incidents.report`.

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `window`     | yes      |

```json
{
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  }
}
```

### create_remediation_plan

Turn a finding into a reviewable plan. Changes nothing.

|          |                                                                                                                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                                                                                                                                                                                   |
| Risk     | `PLAN`                                                                                                                                                                                                                                                              |
| Approval | none                                                                                                                                                                                                                                                                |
| Scope    | project                                                                                                                                                                                                                                                             |
| Live     | connected, for fixtures only                                                                                                                                                                                                                                        |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                                                                                                                                                                          |
| Cursor   | no                                                                                                                                                                                                                                                                  |
| Returns  | `findingRef`, `snapshotDigest`, `profileDigest`, `observedAt`, `resourceKind`, `resourceAlias`, `scopeAlias`, `by`, `risk`, `actual`, `expected`, `moreItems`, `summary`, `steps`, `alternatives`, `affects`, `rollback`, `change`, `unsupportedChange`, `audience` |

Sends nothing. Local algorithm `remediation.plan`.

| Input            | Required |
| ---------------- | -------- |
| `scopeAlias`     | yes      |
| `findingRef`     | yes      |
| `snapshotDigest` | no       |
| `profileDigest`  | no       |

```json
{
  "scopeAlias": "example",
  "findingRef": "ref_example01"
}
```

### deploy_configuration

Plan the difference between a stored configuration and a target.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `PLAN`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `planRef`, `planDigest`, `steps`, `impact`                                 |

Sends nothing. Local algorithm `change.plan.configuration`.

| Input         | Required |
| ------------- | -------- |
| `configRef`   | yes      |
| `targetAlias` | yes      |

```json
{
  "configRef": "ref_example01",
  "targetAlias": "example"
}
```

### deploy_worker

Plan a Worker upload and rollout. Changes nothing.

|          |                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                    |
| Risk     | `PLAN`                                                                                               |
| Approval | none                                                                                                 |
| Scope    | resource                                                                                             |
| Live     | connected, for fixtures only                                                                         |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                           |
| Cursor   | no                                                                                                   |
| Returns  | `planRef`, `planDigest`, `state`, `risk`, `expiresAt`, `steps`, `affects`, `notes`, `recoveryLimits` |

Sends nothing. Local algorithm `change.plan.worker_deploy`.

| Input            | Required |
| ---------------- | -------- |
| `workerAlias`    | yes      |
| `scopeAlias`     | yes      |
| `artifactRef`    | yes      |
| `baselineRef`    | yes      |
| `trafficPercent` | yes      |

```json
{
  "workerAlias": "example",
  "scopeAlias": "example",
  "artifactRef": "ref_example01",
  "baselineRef": "ref_example01",
  "trafficPercent": 1
}
```

### evaluate_security_snapshot

Run a versioned rule set over a stored snapshot.

|          |                                                                                                            |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                          |
| Risk     | `READ`                                                                                                     |
| Approval | none                                                                                                       |
| Scope    | project                                                                                                    |
| Live     | connected, for fixtures only                                                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                 |
| Cursor   | no                                                                                                         |
| Returns  | `ruleSetVersion`, `snapshotDigest`, `profileDigest`, `evaluatedAt`, `observedFrom`, `findings`, `coverage` |

Sends nothing. Local algorithm `findings.evaluate`.

| Input            | Required |
| ---------------- | -------- |
| `scopeAlias`     | yes      |
| `snapshotDigest` | no       |
| `profileDigest`  | no       |
| `ruleSetVersion` | yes      |

```json
{
  "scopeAlias": "example",
  "ruleSetVersion": "sha256:50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c"
}
```

### execute_remediation

Carry out one approved plan in simulation.

|          |                                                  |
| -------- | ------------------------------------------------ |
| Version  | 1                                                |
| Risk     | `DEV_WRITE`                                      |
| Approval | an operator                                      |
| Scope    | resource                                         |
| Live     | never: it only simulates                         |
| Retry    | Never. After `unknown`, read the provider first. |
| Cursor   | no                                               |
| Returns  | `attemptRef`, `state`                            |

Sends nothing. Local algorithm `change.execute.simulated`.

| Input         | Required |
| ------------- | -------- |
| `planRef`     | yes      |
| `approvalRef` | yes      |

```json
{
  "planRef": "ref_example01",
  "approvalRef": "ref_example01"
}
```

### get_account

Describes one granted Cloudflare account.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `ref`, `type`, `createdAt`                                                 |

| Operation         | Request                      | Permission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Paging | State |
| ----------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `accounts.get` v1 | `GET /accounts/{account_id}` | Observability Write or Observability Read or Account Security Insights Partner Integrations Write or Account Security Insights Partner Integrations Read or Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Account Abuse Protection PII Read or Workers R2 Storage Metadata Read or AI Search Index Engine or Account Security Center Insights Write or Account Security Center Insights Read or Auto Rag Write Run Engine or Trust and Safety Write or Trust and Safety Read or DNS View Write or DNS View Read or SCIM Provisioning or Load Balancers Account Write or Load Balancers Account Read or Zero Trust: PII Read or DDoS Botnet Feed Write or DDoS Botnet Feed Read or Workers R2 Storage Write or Workers R2 Storage Read or DDoS Protection Write or DDoS Protection Read or Workers Tail Read or Workers KV Storage Write or Workers KV Storage Read or Workers Scripts Write or Workers Scripts Read or Load Balancing: Monitors and Pools Write or Load Balancing: Monitors and Pools Read or Account Firewall Access Rules Write or Account Firewall Access Rules Read or DNS Firewall Write or DNS Firewall Read or Billing Write or Billing Read or Account Settings Write or Account Settings Read | single | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |

```json
{
  "accountAlias": "example"
}
```

### get_change_baseline

Read what a change would start from. A plan needs the reference and fails if it is outdated.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `baselineRef`, `exists`, `fields`                                          |

Sends nothing. Local algorithm `change.baseline`.

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `scopeAlias`    | yes      |
| `changeKind`    | yes      |

```json
{
  "resourceAlias": "example",
  "scopeAlias": "example",
  "changeKind": "worker.deploy"
}
```

### get_change_plan

Read a stored plan and how far it is.

|          |                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                    |
| Risk     | `READ`                                                                                               |
| Approval | none                                                                                                 |
| Scope    | project                                                                                              |
| Live     | connected, for fixtures only                                                                         |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                           |
| Cursor   | no                                                                                                   |
| Returns  | `planRef`, `planDigest`, `state`, `risk`, `expiresAt`, `steps`, `affects`, `notes`, `recoveryLimits` |

Sends nothing. Local algorithm `change.read`.

| Input     | Required |
| --------- | -------- |
| `planRef` | yes      |

```json
{
  "planRef": "ref_example01"
}
```

### get_resource_details

Show one resource and what it is connected to.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `resource`, `edges`                                                        |

Sends nothing. Local algorithm `inventory.details`.

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `includeEdges`  | no       |

```json
{
  "resourceAlias": "example"
}
```

### get_worker

Describes one Worker. The digest of its source needs a separate permission.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `worker`, `source`                                                         |

| Operation                 | Request                                      | Permission                                                                                                                                                                                                                                                                                                 | Paging  | State |
| ------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| `workers.scripts.list` v1 | `GET /accounts/{account_id}/workers/scripts` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | unpaged | on    |

| Input           | Required |
| --------------- | -------- |
| `workerAlias`   | yes      |
| `includeSource` | no       |

```json
{
  "workerAlias": "example"
}
```

### get_worker_configuration

Describes a Worker's settings, bindings, routes and domains, without any value.

|          |                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------ |
| Version  | 2                                                                                                                  |
| Risk     | `READ`                                                                                                             |
| Approval | none                                                                                                               |
| Scope    | resource                                                                                                           |
| Live     | connected, for fixtures only                                                                                       |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                         |
| Cursor   | no                                                                                                                 |
| Returns  | `ref`, `compatibilityDate`, `compatibilityFlags`, `bindings`, `crons`, `variables`, `secrets`, `routes`, `domains` |

| Operation                  | Request                                                              | Permission                                                                                                                                                                                                                                                                                                 | Paging  | State |
| -------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| `workers.settings.get` v1  | `GET /accounts/{account_id}/workers/scripts/{script_name}/settings`  | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | single  | on    |
| `workers.schedules.get` v1 | `GET /accounts/{account_id}/workers/scripts/{script_name}/schedules` | Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only                      | single  | on    |
| `workers.routes.list` v1   | `GET /zones/{zone_id}/workers/routes`                                | Workers Metadata Read-Only or Workers Routes Write or Workers Routes Read                                                                                                                                                                                                                                  | unpaged | on    |
| `workers.domains.list` v1  | `GET /accounts/{account_id}/workers/domains`                         | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Workers Scripts Write or Workers Scripts Read                                                                                                                                                                | unpaged | on    |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |

```json
{
  "workerAlias": "example"
}
```

### get_worker_logs

Read a Worker's recent log entries with private fields removed.

|          |                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                               |
| Risk     | `READ`                                                                                          |
| Approval | none                                                                                            |
| Scope    | resource                                                                                        |
| Live     | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                      |
| Cursor   | no                                                                                              |
| Returns  | `records`, `withheld`, `signals`                                                                |

| Operation                   | Request                                                             | Permission                                                                                                                           | Paging | State                                                  |
| --------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------ |
| `telemetry.events.query` v1 | `POST /accounts/{account_id}/workers/observability/telemetry/query` | Observability Write or Observability Read or Workers Metadata Read-Only or Workers Observability Write or Workers Observability Read | single | off: the provider's sources name different permissions |

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `scopeAlias`    | yes      |
| `window`        | yes      |
| `level`         | yes      |

```json
{
  "resourceAlias": "example",
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  },
  "level": "debug"
}
```

### get_zone

Describes one granted zone.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `ref`, `name`, `status`, `type`, `paused`, `plan`, `createdAt`             |

| Operation      | Request                | Permission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Paging | State |
| -------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `zones.get` v1 | `GET /zones/{zone_id}` | Hostname Bindings Write or Hostname Bindings Read or Observability Write or Observability Read or Zone Security Insights Partner Assets Read or Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Registrar Sandbox Domains Read or Registrar Sandbox Domains Admin or Precursor Write or Precursor Read or Account Abuse Protection PII Read or Registrar Domains Admin or Zone Security Center Insights Write or Zone Security Center Insights Read or Access: Policies Write or Access: Policies Read or Access: Apps Write or Access: Apps Revoke or Access: Apps Read or Registrar Domains Read or Trust and Safety Write or Trust and Safety Read or Zero Trust: PII Read or Zaraz Edit or Zaraz Read or Zaraz Admin or Access: Apps and Policies Revoke or Access: Apps and Policies Write or Access: Apps and Policies Read or Access: Mutual TLS Certificates Write or Access: Organizations, Identity Providers, and Groups Write or Zone Settings Write or Zone Settings Read or Zone Read or DNS Read or Workers Scripts Write or Workers Scripts Read or Zone Write or Workers Routes Write or Workers Routes Read or Stream Write or Stream Read or SSL and Certificates Write or SSL and Certificates Read or Logs Write or Logs Read or Cache Purge or Page Rules Write or Page Rules Read or Load Balancers Write or Load Balancers Read or Firewall Services Write or Firewall Services Read or DNS Write or Apps Write or Analytics Read | single | on    |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |

```json
{
  "zoneAlias": "example"
}
```

### inspect_access_policies

Shows the policies of one Access application by decision and kind of condition.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `ref`, `type`, `policies`                                                  |

| Operation                 | Request                                                    | Permission                                                                                                                                                                                                     | Paging           | State |
| ------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----- |
| `access.apps.list` v1     | `GET /accounts/{account_id}/access/apps`                   | Access: Apps Write or Access: Apps Revoke or Access: Apps Read or Access: Apps and Policies Revoke or Zero Trust Read or Zero Trust Write or Access: Apps and Policies Write or Access: Apps and Policies Read | page, up to 1000 | on    |
| `access.policies.list` v1 | `GET /accounts/{account_id}/access/apps/{app_id}/policies` | Access: Policies Write or Access: Policies Read or Zero Trust Read or Zero Trust Write or Access: Apps and Policies Write or Access: Apps and Policies Read                                                    | page, up to 1000 | on    |

| Input              | Required |
| ------------------ | -------- |
| `applicationAlias` | yes      |
| `limit`            | no       |
| `cursor`           | no       |

```json
{
  "applicationAlias": "example"
}
```

### inspect_api_security

Shows API Shield's saved endpoints and what kinds of session identifier it uses.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `zone`, `sessionIdentifiers`, `endpoints`                                  |

| Operation                         | Request                                          | Permission                                                                                       | Paging         | State |
| --------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------ | -------------- | ----- |
| `api_shield.configuration.get` v1 | `GET /zones/{zone_id}/api_gateway/configuration` | Account API Gateway or Account API Gateway Read or Domain API Gateway or Domain API Gateway Read | single         | on    |
| `api_shield.operations.list` v1   | `GET /zones/{zone_id}/api_gateway/operations`    | Account API Gateway or Account API Gateway Read or Domain API Gateway or Domain API Gateway Read | page, up to 50 | on    |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |
| `limit`     | no       |
| `cursor`    | no       |

```json
{
  "zoneAlias": "example"
}
```

### inspect_billing

Read costs of one scope. Unassigned shares are named as such.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `basis`, `isInvoice`, `lines`, `totals`, `unpriced`, `signals`             |

| Operation                | Request                                      | Permission                    | Paging | State |
| ------------------------ | -------------------------------------------- | ----------------------------- | ------ | ----- |
| `billing.usage.query` v1 | `POST /accounts/{account_id}/billable/usage` | Billing Write or Billing Read | single | on    |

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `window`     | yes      |

```json
{
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  }
}
```

### inspect_d1_database

Describes one D1 database: size, table count and replication. No contents.

|          |                                                                                 |
| -------- | ------------------------------------------------------------------------------- |
| Version  | 2                                                                               |
| Risk     | `READ`                                                                          |
| Approval | none                                                                            |
| Scope    | resource                                                                        |
| Live     | connected, for fixtures only                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.      |
| Cursor   | no                                                                              |
| Returns  | `ref`, `createdAt`, `version`, `jurisdiction`, `tables`, `bytes`, `replication` |

| Operation             | Request                                                | Permission                                                        | Paging | State |
| --------------------- | ------------------------------------------------------ | ----------------------------------------------------------------- | ------ | ----- |
| `d1.databases.get` v1 | `GET /accounts/{account_id}/d1/database/{database_id}` | D1 Metadata Read or AI Search Index Engine or D1 Read or D1 Write | single | on    |

| Input           | Required |
| --------------- | -------- |
| `databaseAlias` | yes      |

```json
{
  "databaseAlias": "example"
}
```

### inspect_d1_schema

Lists tables, columns and indexes with one fixed query. Reads no rows of a table.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `ref`, `tables`                                                            |

| Operation              | Request                                                       | Permission                                    | Paging | State |
| ---------------------- | ------------------------------------------------------------- | --------------------------------------------- | ------ | ----- |
| `d1.schema.inspect` v1 | `POST /accounts/{account_id}/d1/database/{database_id}/query` | AI Search Index Engine or D1 Read or D1 Write | single | on    |

| Input           | Required |
| --------------- | -------- |
| `databaseAlias` | yes      |

```json
{
  "databaseAlias": "example"
}
```

### inspect_dns_record

Describes one granted DNS record, without its content.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `ref`, `name`, `type`, `proxied`, `ttl`, `modifiedAt`                      |

| Operation            | Request                                            | Permission            | Paging | State |
| -------------------- | -------------------------------------------------- | --------------------- | ------ | ----- |
| `dns.records.get` v1 | `GET /zones/{zone_id}/dns_records/{dns_record_id}` | DNS Read or DNS Write | single | on    |

| Input         | Required |
| ------------- | -------- |
| `recordAlias` | yes      |

```json
{
  "recordAlias": "example"
}
```

### inspect_durable_object

Describes one Durable Object namespace. Lists no objects and reads no state.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `ref`, `className`, `sqlite`, `worker`                                     |

| Operation                            | Request                                                         | Permission                                                                                                                                                                                                                                                                            | Paging           | State |
| ------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----- |
| `durable_objects.namespaces.list` v1 | `GET /accounts/{account_id}/workers/durable_objects/namespaces` | Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | page, up to 1000 | on    |

| Input            | Required |
| ---------------- | -------- |
| `namespaceAlias` | yes      |

```json
{
  "namespaceAlias": "example"
}
```

### inspect_incident

Show one incident with its evidence and competing explanations.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `report`, `draft`                                                          |

Sends nothing. Local algorithm `incidents.inspect`.

| Input            | Required |
| ---------------- | -------- |
| `incidentDigest` | yes      |

```json
{
  "incidentDigest": "sha256:50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c"
}
```

### inspect_pages_deployments

Lists the deployments of one Pages project, without variables or logs.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `ref`, `deployments`                                                       |

| Operation                   | Request                                                                | Permission                                       | Paging         | State |
| --------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------ | -------------- | ----- |
| `pages.deployments.list` v1 | `GET /accounts/{account_id}/pages/projects/{project_name}/deployments` | Pages Metadata Read or Pages Read or Pages Write | page, up to 25 | on    |

| Input          | Required |
| -------------- | -------- |
| `projectAlias` | yes      |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "projectAlias": "example"
}
```

### inspect_queue

Shows who sends to a queue, who reads it and where failed messages go.

|          |                                                                                                     |
| -------- | --------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                   |
| Risk     | `READ`                                                                                              |
| Approval | none                                                                                                |
| Scope    | resource                                                                                            |
| Live     | connected, for fixtures only                                                                        |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                          |
| Cursor   | no                                                                                                  |
| Returns  | `ref`, `createdAt`, `deliveryPaused`, `retentionSeconds`, `producers`, `consumers`, `consumerState` |

| Operation                  | Request                                                  | Permission                                                                                                                                                                                         | Paging  | State |
| -------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| `queues.get` v1            | `GET /accounts/{account_id}/queues/{queue_id}`           | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Queues Metadata Read or Queues Write or Queues Read or Workers Scripts Write or Workers Scripts Read | single  | on    |
| `queues.consumers.list` v1 | `GET /accounts/{account_id}/queues/{queue_id}/consumers` | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Queues Metadata Read or Queues Write or Queues Read or Workers Scripts Write or Workers Scripts Read | unpaged | on    |

| Input        | Required |
| ------------ | -------- |
| `queueAlias` | yes      |

```json
{
  "queueAlias": "example"
}
```

### inspect_r2_bucket

Describes one R2 bucket. With a granted prefix it also counts one page of objects. Object names and contents are never returned.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `bucket`, `objects`                                                        |

| Operation            | Request                                               | Permission                          | Paging            | State |
| -------------------- | ----------------------------------------------------- | ----------------------------------- | ----------------- | ----- |
| `r2.buckets.get` v1  | `GET /accounts/{account_id}/r2/buckets/{bucket_name}` | com.cloudflare.edge.r2.bucket.read  | single            | on    |
| `r2.objects.list` v1 | `GET /{bucket_name}`                                  | Workers R2 Storage Bucket Item Read | token, up to 1000 | on    |

| Input         | Required |
| ------------- | -------- |
| `bucketAlias` | yes      |
| `prefix`      | no       |
| `limit`       | no       |
| `cursor`      | no       |

```json
{
  "bucketAlias": "example"
}
```

### inspect_security_events

Count a zone's security events by kind.

|          |                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------ |
| Version  | 2                                                                                                      |
| Risk     | `READ`                                                                                                 |
| Approval | none                                                                                                   |
| Scope    | zone                                                                                                   |
| Live     | unavailable: `signals.security_events.settings` is off: the provider schema does not name a permission |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                             |
| Cursor   | no                                                                                                     |
| Returns  | `events`, `counts`, `signals`                                                                          |

| Operation                             | Request                                 | Permission     | Paging | State                                               |
| ------------------------------------- | --------------------------------------- | -------------- | ------ | --------------------------------------------------- |
| `signals.security_events.settings` v1 | `POST signals.security_events.settings` | Analytics Read | single | off: the provider schema does not name a permission |
| `signals.security_events.list` v1     | `POST signals.security_events.list`     | Analytics Read | single | off: the provider schema does not name a permission |

| Input        | Required |
| ------------ | -------- |
| `zoneAlias`  | yes      |
| `scopeAlias` | yes      |
| `window`     | yes      |

```json
{
  "zoneAlias": "example",
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  }
}
```

### inspect_security_findings

List the security findings of one scope.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `evaluatedAt`, `observedFrom`, `findings`                                  |

Sends nothing. Local algorithm `findings.list`.

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `severity`   | no       |
| `limit`      | no       |
| `cursor`     | no       |

```json
{
  "scopeAlias": "example"
}
```

### inspect_service_health

Show the health signals known for one resource.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `assessment`, `problems`, `signals`                                        |

| Operation               | Request                             | Permission                                | Paging           | State |
| ----------------------- | ----------------------------------- | ----------------------------------------- | ---------------- | ----- |
| `health_checks.list` v1 | `GET /zones/{zone_id}/healthchecks` | Health Checks Write or Health Checks Read | page, up to 1000 | on    |

| Input           | Required |
| --------------- | -------- |
| `resourceKind`  | yes      |
| `resourceAlias` | yes      |
| `scopeAlias`    | yes      |
| `window`        | yes      |

```json
{
  "resourceKind": "worker",
  "resourceAlias": "example",
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  }
}
```

### inspect_tls_configuration

Reads the encryption settings of one zone.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `zone`, `settings`                                                         |

| Operation               | Request                                      | Permission                                                                                                                                                                             | Paging | State |
| ----------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `zones.settings.get` v1 | `GET /zones/{zone_id}/settings/{setting_id}` | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Zone Settings Write or Zone Settings Read or Workers Routes Write or Workers Routes Read | single | on    |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |

```json
{
  "zoneAlias": "example"
}
```

### inspect_usage

Read named usage metrics of one scope.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `lines`, `hasUnassigned`, `notReported`                                    |

| Operation                | Request                                      | Permission                    | Paging | State |
| ------------------------ | -------------------------------------------- | ----------------------------- | ------ | ----- |
| `billing.usage.query` v1 | `POST /accounts/{account_id}/billable/usage` | Billing Write or Billing Read | single | on    |

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `window`     | yes      |
| `metricKeys` | yes      |

```json
{
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  },
  "metricKeys": ["example"]
}
```

### inspect_waf_rules

Counts firewall and rate limit rules of a zone and its account by phase and action.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `zone`, `phases`                                                           |

| Operation                  | Request                                            | Permission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Paging           | State |
| -------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----- |
| `rulesets.zone.list` v1    | `GET /zones/{zone_id}/rulesets`                    | Account Custom Error Rules Write or Account Custom Error Rules Read or Response Compression Write or Response Compression Read or Account Custom Pages Write or Account Custom Pages Read or Custom Pages Write or Custom Pages Read or Config Settings Write or Config Settings Read or Dynamic URL Redirects Write or Dynamic URL Redirects Read or Cache Settings Write or Cache Settings Read or Custom Errors Write or Custom Errors Read or Origin Write or Origin Read or Managed headers Write or Managed headers Read or Zone Transform Rules Write or Zone Transform Rules Read or Mass URL Redirects Write or Mass URL Redirects Read or Magic Firewall Write or Magic Firewall Read or L4 DDoS Managed Ruleset Write or L4 DDoS Managed Ruleset Read or HTTP DDoS Managed Ruleset Write or HTTP DDoS Managed Ruleset Read or Sanitize Write or Sanitize Read or Transform Rules Write or Transform Rules Read or Select Configuration Write or Select Configuration Read or Bot Management Write or Bot Management Read or Zone WAF Write or Zone WAF Read or Account WAF Write or Account WAF Read or Account Rulesets Read or Account Rulesets Write or Logs Write or Logs Read | cursor, up to 50 | on    |
| `rulesets.zone.get` v1     | `GET /zones/{zone_id}/rulesets/{ruleset_id}`       | Account Custom Error Rules Write or Account Custom Error Rules Read or Response Compression Write or Response Compression Read or Account Custom Pages Write or Account Custom Pages Read or Custom Pages Write or Custom Pages Read or Config Settings Write or Config Settings Read or Dynamic URL Redirects Write or Dynamic URL Redirects Read or Cache Settings Write or Cache Settings Read or Custom Errors Write or Custom Errors Read or Origin Write or Origin Read or Managed headers Write or Managed headers Read or Zone Transform Rules Write or Zone Transform Rules Read or Mass URL Redirects Write or Mass URL Redirects Read or Magic Firewall Write or Magic Firewall Read or L4 DDoS Managed Ruleset Write or L4 DDoS Managed Ruleset Read or HTTP DDoS Managed Ruleset Write or HTTP DDoS Managed Ruleset Read or Sanitize Write or Sanitize Read or Transform Rules Write or Transform Rules Read or Select Configuration Write or Select Configuration Read or Bot Management Write or Bot Management Read or Zone WAF Write or Zone WAF Read or Account WAF Write or Account WAF Read or Account Rulesets Read or Account Rulesets Write or Logs Write or Logs Read | single           | on    |
| `rulesets.account.list` v1 | `GET /accounts/{account_id}/rulesets`              | Account Custom Error Rules Write or Account Custom Error Rules Read or Account Custom Pages Write or Account Custom Pages Read or Mass URL Redirects Write or Mass URL Redirects Read or Magic Firewall Write or Magic Firewall Read or L4 DDoS Managed Ruleset Write or L4 DDoS Managed Ruleset Read or Transform Rules Write or Transform Rules Read or Select Configuration Write or Select Configuration Read or Account WAF Write or Account WAF Read or Account Rulesets Read or Account Rulesets Write or Logs Write or Logs Read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | cursor, up to 50 | on    |
| `rulesets.account.get` v1  | `GET /accounts/{account_id}/rulesets/{ruleset_id}` | Account Custom Error Rules Write or Account Custom Error Rules Read or Account Custom Pages Write or Account Custom Pages Read or Mass URL Redirects Write or Mass URL Redirects Read or Magic Firewall Write or Magic Firewall Read or L4 DDoS Managed Ruleset Write or L4 DDoS Managed Ruleset Read or Transform Rules Write or Transform Rules Read or Select Configuration Write or Select Configuration Read or Account WAF Write or Account WAF Read or Account Rulesets Read or Account Rulesets Write or Logs Write or Logs Read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | single           | on    |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |

```json
{
  "zoneAlias": "example"
}
```

### inspect_worker_deployment

Shows which versions of a Worker receive traffic now and did before.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `ref`, `deployments`                                                       |

| Operation                     | Request                                                                | Permission                                                                                                                                                                                                                                                                                                 | Paging          | State |
| ----------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----- |
| `workers.deployments.list` v1 | `GET /accounts/{account_id}/workers/scripts/{script_name}/deployments` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | page, up to 100 | on    |
| `workers.versions.list` v1    | `GET /accounts/{account_id}/workers/scripts/{script_name}/versions`    | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | page            | on    |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |
| `limit`       | no       |
| `cursor`      | no       |

```json
{
  "workerAlias": "example"
}
```

### inspect_zero_trust

Lists the granted Zero Trust Gateway rules, without their conditions.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation               | Request                                    | Permission                          | Paging  | State |
| ----------------------- | ------------------------------------------ | ----------------------------------- | ------- | ----- |
| `gateway.rules.list` v1 | `GET /accounts/{account_id}/gateway/rules` | Zero Trust Read or Zero Trust Write | unpaged | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_accounts

Lists the Cloudflare accounts this project was granted.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation         | Request                      | Permission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Paging | State |
| ----------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `accounts.get` v1 | `GET /accounts/{account_id}` | Observability Write or Observability Read or Account Security Insights Partner Integrations Write or Account Security Insights Partner Integrations Read or Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Account Abuse Protection PII Read or Workers R2 Storage Metadata Read or AI Search Index Engine or Account Security Center Insights Write or Account Security Center Insights Read or Auto Rag Write Run Engine or Trust and Safety Write or Trust and Safety Read or DNS View Write or DNS View Read or SCIM Provisioning or Load Balancers Account Write or Load Balancers Account Read or Zero Trust: PII Read or DDoS Botnet Feed Write or DDoS Botnet Feed Read or Workers R2 Storage Write or Workers R2 Storage Read or DDoS Protection Write or DDoS Protection Read or Workers Tail Read or Workers KV Storage Write or Workers KV Storage Read or Workers Scripts Write or Workers Scripts Read or Load Balancing: Monitors and Pools Write or Load Balancing: Monitors and Pools Read or Account Firewall Access Rules Write or Account Firewall Access Rules Read or DNS Firewall Write or DNS Firewall Read or Billing Write or Billing Read or Account Settings Write or Account Settings Read | single | on    |

| Input    | Required |
| -------- | -------- |
| `limit`  | no       |
| `cursor` | no       |

```json
{}
```

### list_ai_gateways

Lists the granted AI Gateways, without upstream credentials or export targets.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                     | Request                                          | Permission                                                                                                             | Paging          | State |
| ----------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------- | ----- |
| `ai_gateway.gateways.list` v1 | `GET /accounts/{account_id}/ai-gateway/gateways` | AI Gateway Metadata Read or AI Search Index Engine or Auto Rag Write Run Engine or AI Gateway Write or AI Gateway Read | page, up to 100 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_audit_receipts

List this project's redacted activity receipts.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

Sends nothing. Local algorithm `audit.list`.

| Input    | Required |
| -------- | -------- |
| `tool`   | no       |
| `limit`  | no       |
| `cursor` | no       |

```json
{}
```

### list_capabilities

List the tools granted to this project and why any cannot be used.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `registryRevision`, `tools`                                                |

Sends nothing. Local algorithm `registry.capabilities`.

| Input | Required |
| ----- | -------- |

```json
{}
```

### list_containers

Lists the granted container applications, without variables, keys or images.

|          |                                                                                             |
| -------- | ------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                           |
| Risk     | `READ`                                                                                      |
| Approval | none                                                                                        |
| Scope    | account                                                                                     |
| Live     | unavailable: `containers.applications.list` is off: the provider schema names no permission |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                  |
| Cursor   | yes, bound to the caller and the query                                                      |
| Returns  | `items`                                                                                     |

| Operation                         | Request                                              | Permission | Paging           | State                                        |
| --------------------------------- | ---------------------------------------------------- | ---------- | ---------------- | -------------------------------------------- |
| `containers.applications.list` v1 | `GET /accounts/{account_id}/containers/applications` | not named  | token, up to 500 | off: the provider schema names no permission |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_d1_databases

Lists the granted D1 databases of one account.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation              | Request                                  | Permission                                                        | Paging            | State |
| ---------------------- | ---------------------------------------- | ----------------------------------------------------------------- | ----------------- | ----- |
| `d1.databases.list` v1 | `GET /accounts/{account_id}/d1/database` | D1 Metadata Read or AI Search Index Engine or D1 Read or D1 Write | page, up to 10000 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_dns_records

Lists the granted DNS records of one zone, without their content.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation             | Request                            | Permission            | Paging              | State |
| --------------------- | ---------------------------------- | --------------------- | ------------------- | ----- |
| `dns.records.list` v1 | `GET /zones/{zone_id}/dns_records` | DNS Read or DNS Write | page, up to 5000000 | on    |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |
| `filter`    | no       |
| `limit`     | no       |
| `cursor`    | no       |

```json
{
  "zoneAlias": "example"
}
```

### list_kv_namespaces

Lists the granted KV namespaces of one account. No keys and no values.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation               | Request                                            | Permission                                                                              | Paging           | State |
| ----------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------- | ----- |
| `kv.namespaces.list` v1 | `GET /accounts/{account_id}/storage/kv/namespaces` | Workers KV Storage Metadata Read or Workers KV Storage Write or Workers KV Storage Read | page, up to 1000 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_pages_projects

Lists the granted Pages projects of one account.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                | Request                                     | Permission                                       | Paging         | State |
| ------------------------ | ------------------------------------------- | ------------------------------------------------ | -------------- | ----- |
| `pages.projects.list` v1 | `GET /accounts/{account_id}/pages/projects` | Pages Metadata Read or Pages Read or Pages Write | page, up to 10 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_r2_buckets

Lists the granted R2 buckets of one account.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation            | Request                                 | Permission                                                                                                                                     | Paging             | State |
| -------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ----- |
| `r2.buckets.list` v1 | `GET /accounts/{account_id}/r2/buckets` | Workers R2 Storage Metadata Read or AI Search Index Engine or Auto Rag Write Run Engine or Workers R2 Storage Write or Workers R2 Storage Read | cursor, up to 1000 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_resources

List the project's known resources of the given kinds.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

Sends nothing. Local algorithm `inventory.list`.

| Input        | Required |
| ------------ | -------- |
| `kinds`      | no       |
| `scopeAlias` | no       |
| `limit`      | no       |
| `cursor`     | no       |

```json
{}
```

### list_vectorize_indexes

Lists the granted Vectorize indexes. Reads no vectors.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                   | Request                                           | Permission                                                     | Paging  | State |
| --------------------------- | ------------------------------------------------- | -------------------------------------------------------------- | ------- | ----- |
| `vectorize.indexes.list` v1 | `GET /accounts/{account_id}/vectorize/v2/indexes` | Auto Rag Write Run Engine or Vectorize Write or Vectorize Read | unpaged | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_worker_builds

Lists CI builds of one Worker, without logs. Does not say what is deployed.

|          |                                                                                              |
| -------- | -------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                            |
| Risk     | `READ`                                                                                       |
| Approval | none                                                                                         |
| Scope    | resource                                                                                     |
| Live     | unavailable: `workers.builds.list` is off: the provider's sources name different permissions |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                   |
| Cursor   | yes, bound to the caller and the query                                                       |
| Returns  | `ref`, `builds`                                                                              |

| Operation                | Request                                                                 | Permission                                                        | Paging          | State                                                  |
| ------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------- | ------------------------------------------------------ |
| `workers.builds.list` v1 | `GET /accounts/{account_id}/builds/workers/{external_script_id}/builds` | Workers Metadata Read-Only or Workers CI Write or Workers CI Read | page, up to 200 | off: the provider's sources name different permissions |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |
| `limit`       | no       |
| `cursor`      | no       |

```json
{
  "workerAlias": "example"
}
```

### list_workers

Lists the granted Workers of one account.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                 | Request                                      | Permission                                                                                                                                                                                                                                                                                                 | Paging  | State |
| ------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| `workers.scripts.list` v1 | `GET /accounts/{account_id}/workers/scripts` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | unpaged | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_workers_ai_models

Lists the Workers AI model catalogue. Runs no model.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation             | Request                                       | Permission                                                                                                             | Paging | State |
| --------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `ai.models.search` v1 | `GET /accounts/{account_id}/ai/models/search` | Workers AI Metadata Read or AI Search Index Engine or Auto Rag Write Run Engine or Workers AI Write or Workers AI Read | page   | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_workflows

Lists the granted Workflows. Reads no instances and starts none.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation           | Request                                | Permission                                                                                                                                                                                                                                                                                                 | Paging          | State |
| ------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----- |
| `workflows.list` v1 | `GET /accounts/{account_id}/workflows` | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Individual Workers Metadata Read-Only or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Admin or Workers Tail Read or Workers Scripts Write or Workers Scripts Read | page, up to 100 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_zones

Lists the granted zones of one account. Other zones are neither shown nor counted.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation       | Request      | Permission | Paging         | State |
| --------------- | ------------ | ---------- | -------------- | ----- |
| `zones.list` v1 | `GET /zones` | Zone Read  | page, up to 50 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `filter`       | no       |
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### plan_recovery

Plan how to undo what another plan left behind. Changes nothing.

|          |                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                    |
| Risk     | `PLAN`                                                                                               |
| Approval | none                                                                                                 |
| Scope    | project                                                                                              |
| Live     | connected, for fixtures only                                                                         |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                           |
| Cursor   | no                                                                                                   |
| Returns  | `planRef`, `planDigest`, `state`, `risk`, `expiresAt`, `steps`, `affects`, `notes`, `recoveryLimits` |

Sends nothing. Local algorithm `change.plan.recovery`.

| Input     | Required |
| --------- | -------- |
| `planRef` | yes      |

```json
{
  "planRef": "ref_example01"
}
```

### query_logs

Search one resource's logs by level and time.

|          |                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                               |
| Risk     | `READ`                                                                                          |
| Approval | none                                                                                            |
| Scope    | resource                                                                                        |
| Live     | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                      |
| Cursor   | yes, bound to the caller and the query                                                          |
| Returns  | `records`, `withheld`, `signals`                                                                |

| Operation                   | Request                                                             | Permission                                                                                                                           | Paging | State                                                  |
| --------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------ |
| `telemetry.events.query` v1 | `POST /accounts/{account_id}/workers/observability/telemetry/query` | Observability Write or Observability Read or Workers Metadata Read-Only or Workers Observability Write or Workers Observability Read | single | off: the provider's sources name different permissions |

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `scopeAlias`    | yes      |
| `window`        | yes      |
| `level`         | yes      |
| `limit`         | yes      |
| `cursor`        | yes      |

```json
{
  "resourceAlias": "example",
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  },
  "level": "debug",
  "limit": 1,
  "cursor": "example"
}
```

### query_queue_metrics

Read backlog, dead-letter and consumer metrics of one queue.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 2                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | connected, for fixtures only                                               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `signals`                                                                  |

| Operation               | Request                                                | Permission                                                                                                                                                                                         | Paging | State |
| ----------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `queues.metrics.get` v1 | `GET /accounts/{account_id}/queues/{queue_id}/metrics` | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Queues Metadata Read or Queues Write or Queues Read or Workers Scripts Write or Workers Scripts Read | single | on    |

| Input         | Required |
| ------------- | -------- |
| `queueAlias`  | yes      |
| `scopeAlias`  | yes      |
| `metricNames` | yes      |
| `window`      | yes      |
| `granularity` | yes      |

```json
{
  "queueAlias": "example",
  "scopeAlias": "example",
  "metricNames": ["queue.written"],
  "window": {
    "start": "example",
    "end": "example"
  },
  "granularity": "minute"
}
```

### query_security_events

List a zone's security events. Visitor details are removed.

|          |                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------ |
| Version  | 2                                                                                                      |
| Risk     | `READ`                                                                                                 |
| Approval | none                                                                                                   |
| Scope    | zone                                                                                                   |
| Live     | unavailable: `signals.security_events.settings` is off: the provider schema does not name a permission |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                             |
| Cursor   | no                                                                                                     |
| Returns  | `events`, `counts`, `signals`                                                                          |

| Operation                             | Request                                 | Permission     | Paging | State                                               |
| ------------------------------------- | --------------------------------------- | -------------- | ------ | --------------------------------------------------- |
| `signals.security_events.settings` v1 | `POST signals.security_events.settings` | Analytics Read | single | off: the provider schema does not name a permission |
| `signals.security_events.list` v1     | `POST signals.security_events.list`     | Analytics Read | single | off: the provider schema does not name a permission |

| Input        | Required |
| ------------ | -------- |
| `zoneAlias`  | yes      |
| `scopeAlias` | yes      |
| `window`     | yes      |
| `eventKinds` | yes      |
| `limit`      | yes      |

```json
{
  "zoneAlias": "example",
  "scopeAlias": "example",
  "window": {
    "start": "example",
    "end": "example"
  },
  "eventKinds": ["block"],
  "limit": 1
}
```

### query_worker_analytics

Read named metrics of one Worker over a time window.

|          |                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                         |
| Risk     | `READ`                                                                                                    |
| Approval | none                                                                                                      |
| Scope    | resource                                                                                                  |
| Live     | unavailable: `signals.worker_invocations.settings` is off: the provider schema does not name a permission |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                |
| Cursor   | no                                                                                                        |
| Returns  | `signals`                                                                                                 |

| Operation                                 | Request                                     | Permission             | Paging | State                                               |
| ----------------------------------------- | ------------------------------------------- | ---------------------- | ------ | --------------------------------------------------- |
| `signals.worker_invocations.settings` v1  | `POST signals.worker_invocations.settings`  | Account Analytics Read | single | off: the provider schema does not name a permission |
| `signals.worker_invocations.by_minute` v1 | `POST signals.worker_invocations.by_minute` | Account Analytics Read | single | off: the provider schema does not name a permission |
| `signals.worker_invocations.by_hour` v1   | `POST signals.worker_invocations.by_hour`   | Account Analytics Read | single | off: the provider schema does not name a permission |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |
| `scopeAlias`  | yes      |
| `metricNames` | yes      |
| `window`      | yes      |
| `granularity` | yes      |

```json
{
  "workerAlias": "example",
  "scopeAlias": "example",
  "metricNames": ["worker.requests"],
  "window": {
    "start": "example",
    "end": "example"
  },
  "granularity": "minute"
}
```

### rollback_worker

Plan a return to an earlier Worker version. Stored data is not rolled back.

|          |                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                    |
| Risk     | `PLAN`                                                                                               |
| Approval | none                                                                                                 |
| Scope    | resource                                                                                             |
| Live     | connected, for fixtures only                                                                         |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                           |
| Cursor   | no                                                                                                   |
| Returns  | `planRef`, `planDigest`, `state`, `risk`, `expiresAt`, `steps`, `affects`, `notes`, `recoveryLimits` |

Sends nothing. Local algorithm `change.plan.worker_rollback`.

| Input               | Required |
| ------------------- | -------- |
| `workerAlias`       | yes      |
| `scopeAlias`        | yes      |
| `knownVersionAlias` | yes      |
| `baselineRef`       | yes      |

```json
{
  "workerAlias": "example",
  "scopeAlias": "example",
  "knownVersionAlias": "example",
  "baselineRef": "ref_example01"
}
```

### search_resources

Search the project's known resources by name, kind or alias.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

Sends nothing. Local algorithm `inventory.search`.

| Input    | Required |
| -------- | -------- |
| `query`  | yes      |
| `kinds`  | no       |
| `limit`  | no       |
| `cursor` | no       |

```json
{
  "query": "example"
}
```

### submit_change_for_review

Hand a plan and its evidence to an independent reviewer.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `PLAN`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `proposalRef`, `state`                                                     |

Sends nothing. Local algorithm `workflow.submit`.

| Input          | Required |
| -------------- | -------- |
| `planRef`      | yes      |
| `evidenceRefs` | yes      |

```json
{
  "planRef": "ref_example01",
  "evidenceRefs": ["ref_example01"]
}
```

### validate_configuration

Check a stored configuration against a target. Changes nothing.

|          |                                                                                                                             |
| -------- | --------------------------------------------------------------------------------------------------------------------------- |
| Version  | 2                                                                                                                           |
| Risk     | `READ`                                                                                                                      |
| Approval | none                                                                                                                        |
| Scope    | resource                                                                                                                    |
| Live     | connected, for fixtures only                                                                                                |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                                  |
| Cursor   | no                                                                                                                          |
| Returns  | `configRef`, `workerAlias`, `scopeAlias`, `result`, `sourceDigest`, `lockDigest`, `reviewDigest`, `bindings`, `diagnostics` |

Sends nothing. Local algorithm `change.validate`.

| Input         | Required |
| ------------- | -------- |
| `configRef`   | yes      |
| `workerAlias` | yes      |
| `scopeAlias`  | yes      |

```json
{
  "configRef": "ref_example01",
  "workerAlias": "example",
  "scopeAlias": "example"
}
```

### verify_remediation

Check fresh evidence against a plan's expected result.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter yet                                                             |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `disposition`                                                              |

Sends nothing. Local algorithm `remediation.verify`.

| Input             | Required |
| ----------------- | -------- |
| `planRef`         | yes      |
| `postEvidenceRef` | yes      |

```json
{
  "planRef": "ref_example01",
  "postEvidenceRef": "ref_example01"
}
```
