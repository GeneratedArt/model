# Tool reference

<!-- Written by test/guide/reference/write.ts from the tool descriptors. Do not edit. -->

60 tools, from the descriptors in [the registry](../../mcp/registry/README.md) and the operation manifest `sha256:a26ff6e456edace294640762cae73eb8cb2b04480ea242f7595394db95ebe513`, reviewed against [cloudflare/api-schemas](https://github.com/cloudflare/api-schemas/tree/194ec6f335455631b89ae8d33a1ceb991831076b) at `194ec6f335455631b89ae8d33a1ceb991831076b`.

**None of them runs against Cloudflare.** 12 are unavailable even with an adapter, and the table says why. All results so far are `evidenceClass: "synthetic"`.

Try one offline:

```bash
node packages/cloudflare/src/guide/reference/example.ts get_zone
```

What holds for all of them is in [Errors and answers](answers.md). A permission is a candidate from the provider's schema. Any one of those named may do.

| Tool                                                          | Risk        | Live                                                                                            |
| ------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------- |
| [audit_security_configuration](#audit_security_configuration) | `READ`      | no adapter or grant yet                                                                         |
| [compare_inventory](#compare_inventory)                       | `READ`      | no adapter or grant yet                                                                         |
| [configure_resource](#configure_resource)                     | `PLAN`      | no adapter or grant yet                                                                         |
| [create_incident_report](#create_incident_report)             | `READ`      | no adapter or grant yet                                                                         |
| [create_remediation_plan](#create_remediation_plan)           | `PLAN`      | no adapter or grant yet                                                                         |
| [deploy_configuration](#deploy_configuration)                 | `PLAN`      | no adapter or grant yet                                                                         |
| [deploy_worker](#deploy_worker)                               | `PLAN`      | no adapter or grant yet                                                                         |
| [evaluate_security_snapshot](#evaluate_security_snapshot)     | `READ`      | no adapter or grant yet                                                                         |
| [execute_remediation](#execute_remediation)                   | `DEV_WRITE` | never: it only simulates                                                                        |
| [get_account](#get_account)                                   | `READ`      | unavailable: `accounts.list` is off: the provider schema names no permission                    |
| [get_resource_details](#get_resource_details)                 | `READ`      | no adapter or grant yet                                                                         |
| [get_worker](#get_worker)                                     | `READ`      | no adapter or grant yet                                                                         |
| [get_worker_configuration](#get_worker_configuration)         | `READ`      | no adapter or grant yet                                                                         |
| [get_worker_logs](#get_worker_logs)                           | `READ`      | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions |
| [get_zone](#get_zone)                                         | `READ`      | no adapter or grant yet                                                                         |
| [inspect_access_policies](#inspect_access_policies)           | `READ`      | no adapter or grant yet                                                                         |
| [inspect_api_security](#inspect_api_security)                 | `READ`      | no adapter or grant yet                                                                         |
| [inspect_billing](#inspect_billing)                           | `READ`      | unavailable: `billing.usage.get` is off: the provider deprecated it                             |
| [inspect_d1_database](#inspect_d1_database)                   | `READ`      | no adapter or grant yet                                                                         |
| [inspect_d1_schema](#inspect_d1_schema)                       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_dns_record](#inspect_dns_record)                     | `READ`      | no adapter or grant yet                                                                         |
| [inspect_durable_object](#inspect_durable_object)             | `READ`      | no adapter or grant yet                                                                         |
| [inspect_incident](#inspect_incident)                         | `READ`      | no adapter or grant yet                                                                         |
| [inspect_pages_deployments](#inspect_pages_deployments)       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_queue](#inspect_queue)                               | `READ`      | no adapter or grant yet                                                                         |
| [inspect_r2_bucket](#inspect_r2_bucket)                       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_security_events](#inspect_security_events)           | `READ`      | unavailable: `graphql.security_events` is not in the manifest                                   |
| [inspect_security_findings](#inspect_security_findings)       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_service_health](#inspect_service_health)             | `READ`      | unavailable: `graphql.worker_metrics` is not in the manifest                                    |
| [inspect_tls_configuration](#inspect_tls_configuration)       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_usage](#inspect_usage)                               | `READ`      | unavailable: `billing.usage.get` is off: the provider deprecated it                             |
| [inspect_waf_rules](#inspect_waf_rules)                       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_worker_deployment](#inspect_worker_deployment)       | `READ`      | no adapter or grant yet                                                                         |
| [inspect_zero_trust](#inspect_zero_trust)                     | `READ`      | no adapter or grant yet                                                                         |
| [list_accounts](#list_accounts)                               | `READ`      | unavailable: `accounts.list` is off: the provider schema names no permission                    |
| [list_ai_gateways](#list_ai_gateways)                         | `READ`      | no adapter or grant yet                                                                         |
| [list_audit_receipts](#list_audit_receipts)                   | `READ`      | no adapter or grant yet                                                                         |
| [list_capabilities](#list_capabilities)                       | `READ`      | no adapter or grant yet                                                                         |
| [list_containers](#list_containers)                           | `READ`      | unavailable: `containers.applications.list` is off: the provider schema names no permission     |
| [list_d1_databases](#list_d1_databases)                       | `READ`      | no adapter or grant yet                                                                         |
| [list_dns_records](#list_dns_records)                         | `READ`      | no adapter or grant yet                                                                         |
| [list_kv_namespaces](#list_kv_namespaces)                     | `READ`      | no adapter or grant yet                                                                         |
| [list_pages_projects](#list_pages_projects)                   | `READ`      | no adapter or grant yet                                                                         |
| [list_r2_buckets](#list_r2_buckets)                           | `READ`      | no adapter or grant yet                                                                         |
| [list_resources](#list_resources)                             | `READ`      | no adapter or grant yet                                                                         |
| [list_vectorize_indexes](#list_vectorize_indexes)             | `READ`      | no adapter or grant yet                                                                         |
| [list_worker_builds](#list_worker_builds)                     | `READ`      | unavailable: `workers.builds.list` is off: the provider's sources name different permissions    |
| [list_workers](#list_workers)                                 | `READ`      | no adapter or grant yet                                                                         |
| [list_workers_ai_models](#list_workers_ai_models)             | `READ`      | no adapter or grant yet                                                                         |
| [list_workflows](#list_workflows)                             | `READ`      | no adapter or grant yet                                                                         |
| [list_zones](#list_zones)                                     | `READ`      | no adapter or grant yet                                                                         |
| [query_logs](#query_logs)                                     | `READ`      | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions |
| [query_queue_metrics](#query_queue_metrics)                   | `READ`      | no adapter or grant yet                                                                         |
| [query_security_events](#query_security_events)               | `READ`      | unavailable: `graphql.security_events` is not in the manifest                                   |
| [query_worker_analytics](#query_worker_analytics)             | `READ`      | unavailable: `graphql.worker_metrics` is not in the manifest                                    |
| [rollback_worker](#rollback_worker)                           | `PLAN`      | no adapter or grant yet                                                                         |
| [search_resources](#search_resources)                         | `READ`      | no adapter or grant yet                                                                         |
| [submit_change_for_review](#submit_change_for_review)         | `PLAN`      | no adapter or grant yet                                                                         |
| [validate_configuration](#validate_configuration)             | `READ`      | no adapter or grant yet                                                                         |
| [verify_remediation](#verify_remediation)                     | `READ`      | no adapter or grant yet                                                                         |

## Tools

### audit_security_configuration

Compare a stored snapshot with the required profile.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `findings`, `passed`, `unknown`                                            |

Sends nothing. Local algorithm `findings.audit`.

| Input         | Required |
| ------------- | -------- |
| `snapshotRef` | yes      |
| `profileRef`  | yes      |

```json
{
  "snapshotRef": "ref_example01",
  "profileRef": "ref_example01"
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
| Live     | no adapter or grant yet                                                    |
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

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `PLAN`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `planRef`, `planDigest`, `steps`, `impact`                                 |

Sends nothing. Local algorithm `change.plan.resource`.

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `baselineRef`   | yes      |
| `intent`        | yes      |

```json
{
  "resourceAlias": "example",
  "baselineRef": "ref_example01",
  "intent": {
    "kind": "dns_record",
    "recordType": "A",
    "targetAlias": "example",
    "ttl": 1,
    "proxied": false
  }
}
```

### create_incident_report

Detect incidents in a window and draft an issue. Posts nothing.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `incidentRefs`, `draftTitle`, `draftBody`                                  |

Sends nothing. Local algorithm `incidents.report`.

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `window`     | yes      |

```json
{
  "scopeAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### create_remediation_plan

Turn a finding into a reviewable plan. Changes nothing.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `PLAN`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `planRef`, `planDigest`, `steps`, `impact`                                 |

Sends nothing. Local algorithm `remediation.plan`.

| Input         | Required |
| ------------- | -------- |
| `findingRef`  | yes      |
| `baselineRef` | yes      |

```json
{
  "findingRef": "ref_example01",
  "baselineRef": "ref_example01"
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
| Live     | no adapter or grant yet                                                    |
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

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `PLAN`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `planRef`, `planDigest`, `steps`, `impact`                                 |

Sends nothing. Local algorithm `change.plan.worker_deploy`.

| Input            | Required |
| ---------------- | -------- |
| `workerAlias`    | yes      |
| `artifactRef`    | yes      |
| `baselineRef`    | yes      |
| `trafficPercent` | yes      |

```json
{
  "workerAlias": "example",
  "artifactRef": "ref_example01",
  "baselineRef": "ref_example01",
  "trafficPercent": 0
}
```

### evaluate_security_snapshot

Run a versioned rule set over a stored snapshot.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `findings`, `passed`, `unknown`                                            |

Sends nothing. Local algorithm `findings.evaluate`.

| Input            | Required |
| ---------------- | -------- |
| `snapshotRef`    | yes      |
| `ruleSetVersion` | yes      |

```json
{
  "snapshotRef": "ref_example01",
  "ruleSetVersion": "example"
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

Show one assigned account.

|          |                                                                              |
| -------- | ---------------------------------------------------------------------------- |
| Version  | 1                                                                            |
| Risk     | `READ`                                                                       |
| Approval | none                                                                         |
| Scope    | account                                                                      |
| Live     | unavailable: `accounts.list` is off: the provider schema names no permission |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.   |
| Cursor   | no                                                                           |
| Returns  | `alias`, `kind`, `name`, `state`, `observedAt`                               |

| Operation          | Request         | Permission | Paging         | State                                        |
| ------------------ | --------------- | ---------- | -------------- | -------------------------------------------- |
| `accounts.list` v1 | `GET /accounts` | not named  | page, up to 50 | off: the provider schema names no permission |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |

```json
{
  "accountAlias": "example"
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
| Live     | no adapter or grant yet                                                    |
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

Show one Worker's metadata. Source code is not included.

|          |                                                                                  |
| -------- | -------------------------------------------------------------------------------- |
| Version  | 1                                                                                |
| Risk     | `READ`                                                                           |
| Approval | none                                                                             |
| Scope    | resource                                                                         |
| Live     | no adapter or grant yet                                                          |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.       |
| Cursor   | no                                                                               |
| Returns  | `alias`, `kind`, `name`, `state`, `observedAt`, `latestVersionAlias`, `handlers` |

| Operation                  | Request                                                             | Permission                                                                                                                                                                                                                                                                                                 | Paging | State |
| -------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `workers.settings.get` v1  | `GET /accounts/{account_id}/workers/scripts/{script_name}/settings` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | single | on    |
| `workers.versions.list` v1 | `GET /accounts/{account_id}/workers/scripts/{script_name}/versions` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | page   | on    |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |

```json
{
  "workerAlias": "example"
}
```

### get_worker_configuration

Show a Worker's bindings and settings, without any values.

|          |                                                                                |
| -------- | ------------------------------------------------------------------------------ |
| Version  | 1                                                                              |
| Risk     | `READ`                                                                         |
| Approval | none                                                                           |
| Scope    | resource                                                                       |
| Live     | no adapter or grant yet                                                        |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.     |
| Cursor   | no                                                                             |
| Returns  | `workerAlias`, `compatibilityDate`, `compatibilityFlags`, `bindings`, `routes` |

| Operation                 | Request                                                             | Permission                                                                                                                                                                                                                                                                                                 | Paging  | State |
| ------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| `workers.settings.get` v1 | `GET /accounts/{account_id}/workers/scripts/{script_name}/settings` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | single  | on    |
| `workers.domains.list` v1 | `GET /accounts/{account_id}/workers/domains`                        | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Workers Scripts Write or Workers Scripts Read                                                                                                                                                                | unpaged | on    |
| `workers.routes.list` v1  | `GET /zones/{zone_id}/workers/routes`                               | Workers Metadata Read-Only or Workers Routes Write or Workers Routes Read                                                                                                                                                                                                                                  | unpaged | on    |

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
| Version  | 1                                                                                               |
| Risk     | `READ`                                                                                          |
| Approval | none                                                                                            |
| Scope    | resource                                                                                        |
| Live     | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                      |
| Cursor   | yes, bound to the caller and the query                                                          |
| Returns  | `items`                                                                                         |

| Operation                   | Request                                                             | Permission                                                                                                                           | Paging | State                                                  |
| --------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------ |
| `telemetry.events.query` v1 | `POST /accounts/{account_id}/workers/observability/telemetry/query` | Observability Write or Observability Read or Workers Metadata Read-Only or Workers Observability Write or Workers Observability Read | single | off: the provider's sources name different permissions |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |
| `window`      | yes      |
| `limit`       | no       |
| `cursor`      | no       |

```json
{
  "workerAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### get_zone

Show one assigned zone.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `alias`, `kind`, `name`, `state`, `observedAt`, `status`                   |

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

Summarize Access applications and policies, without people.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                 | Request                                                    | Permission                                                                                                                                                                                                     | Paging           | State |
| ------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----- |
| `access.apps.list` v1     | `GET /accounts/{account_id}/access/apps`                   | Access: Apps Write or Access: Apps Revoke or Access: Apps Read or Access: Apps and Policies Revoke or Zero Trust Read or Zero Trust Write or Access: Apps and Policies Write or Access: Apps and Policies Read | page, up to 1000 | on    |
| `access.policies.list` v1 | `GET /accounts/{account_id}/access/apps/{app_id}/policies` | Access: Policies Write or Access: Policies Read or Zero Trust Read or Zero Trust Write or Access: Apps and Policies Write or Access: Apps and Policies Read                                                    | page, up to 1000 | on    |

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

### inspect_api_security

Show a zone's API Shield configuration.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `enabled`, `operationCount`                                                |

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
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | unavailable: `billing.usage.get` is off: the provider deprecated it        |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `window`, `lines`                                                          |

| Operation              | Request                                    | Permission   | Paging | State                           |
| ---------------------- | ------------------------------------------ | ------------ | ------ | ------------------------------- |
| `billing.usage.get` v1 | `GET /accounts/{account_id}/billing/usage` | Billing Read | single | off: the provider deprecated it |

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `window`     | yes      |

```json
{
  "scopeAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### inspect_d1_database

Show one D1 database's size and table count.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `alias`, `kind`, `name`, `state`, `observedAt`, `sizeBytes`, `tableCount`  |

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

Show the tables, columns and indexes of a D1 database. No rows.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `tables`                                                                   |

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

Show one assigned DNS record. Sensitive content is hidden.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `alias`, `type`, `content`, `proxied`, `ttl`                               |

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

Show one Durable Object namespace. No stored objects.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `alias`, `kind`, `name`, `state`, `observedAt`, `workerAlias`, `className` |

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

|          |                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| Version  | 1                                                                                                            |
| Risk     | `READ`                                                                                                       |
| Approval | none                                                                                                         |
| Scope    | project                                                                                                      |
| Live     | no adapter or grant yet                                                                                      |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                                   |
| Cursor   | no                                                                                                           |
| Returns  | `incidentRef`, `fingerprint`, `status`, `affected`, `firstSeen`, `lastSeen`, `hypotheses`, `missingEvidence` |

Sends nothing. Local algorithm `incidents.inspect`.

| Input         | Required |
| ------------- | -------- |
| `incidentRef` | yes      |

```json
{
  "incidentRef": "ref_example01"
}
```

### inspect_pages_deployments

List the deployments of one Pages project.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                   | Request                                                                | Permission                                       | Paging         | State |
| --------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------ | -------------- | ----- |
| `pages.deployments.list` v1 | `GET /accounts/{account_id}/pages/projects/{project_name}/deployments` | Pages Metadata Read or Pages Read or Pages Write | page, up to 25 | on    |

| Input        | Required |
| ------------ | -------- |
| `pagesAlias` | yes      |
| `limit`      | no       |
| `cursor`     | no       |

```json
{
  "pagesAlias": "example"
}
```

### inspect_queue

Show a queue, its consumers and its dead-letter queue. No messages.

|          |                                                                                |
| -------- | ------------------------------------------------------------------------------ |
| Version  | 1                                                                              |
| Risk     | `READ`                                                                         |
| Approval | none                                                                           |
| Scope    | resource                                                                       |
| Live     | no adapter or grant yet                                                        |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.     |
| Cursor   | no                                                                             |
| Returns  | `alias`, `kind`, `name`, `state`, `observedAt`, `deadLetterAlias`, `consumers` |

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

Show an R2 bucket and a page of object metadata. No content.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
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

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | unavailable: `graphql.security_events` is not in the manifest              |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `window`, `counts`                                                         |

| Operation                 | Request | Permission | Paging  | State               |
| ------------------------- | ------- | ---------- | ------- | ------------------- |
| `graphql.security_events` | unknown | unknown    | unknown | not in the manifest |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |
| `window`    | yes      |

```json
{
  "zoneAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### inspect_security_findings

List the security findings of one scope.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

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
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | unavailable: `graphql.worker_metrics` is not in the manifest               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `state`, `signals`                                                         |

| Operation                | Request                             | Permission                                | Paging           | State               |
| ------------------------ | ----------------------------------- | ----------------------------------------- | ---------------- | ------------------- |
| `health_checks.list` v1  | `GET /zones/{zone_id}/healthchecks` | Health Checks Write or Health Checks Read | page, up to 1000 | on                  |
| `graphql.worker_metrics` | unknown                             | unknown                                   | unknown          | not in the manifest |

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `window`        | yes      |

```json
{
  "resourceAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### inspect_tls_configuration

Show a zone's TLS settings.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `settings`                                                                 |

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
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | unavailable: `billing.usage.get` is off: the provider deprecated it        |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `window`, `series`                                                         |

| Operation              | Request                                    | Permission   | Paging | State                           |
| ---------------------- | ------------------------------------------ | ------------ | ------ | ------------------------------- |
| `billing.usage.get` v1 | `GET /accounts/{account_id}/billing/usage` | Billing Read | single | off: the provider deprecated it |

| Input        | Required |
| ------------ | -------- |
| `scopeAlias` | yes      |
| `window`     | yes      |
| `metricKeys` | yes      |

```json
{
  "scopeAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  },
  "metricKeys": ["example"]
}
```

### inspect_waf_rules

Summarize a zone's WAF rules. Expressions are left out.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation               | Request                                      | Permission                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Paging           | State |
| ----------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----- |
| `rulesets.zone.list` v1 | `GET /zones/{zone_id}/rulesets`              | Account Custom Error Rules Write or Account Custom Error Rules Read or Response Compression Write or Response Compression Read or Account Custom Pages Write or Account Custom Pages Read or Custom Pages Write or Custom Pages Read or Config Settings Write or Config Settings Read or Dynamic URL Redirects Write or Dynamic URL Redirects Read or Cache Settings Write or Cache Settings Read or Custom Errors Write or Custom Errors Read or Origin Write or Origin Read or Managed headers Write or Managed headers Read or Zone Transform Rules Write or Zone Transform Rules Read or Mass URL Redirects Write or Mass URL Redirects Read or Magic Firewall Write or Magic Firewall Read or L4 DDoS Managed Ruleset Write or L4 DDoS Managed Ruleset Read or HTTP DDoS Managed Ruleset Write or HTTP DDoS Managed Ruleset Read or Sanitize Write or Sanitize Read or Transform Rules Write or Transform Rules Read or Select Configuration Write or Select Configuration Read or Bot Management Write or Bot Management Read or Zone WAF Write or Zone WAF Read or Account WAF Write or Account WAF Read or Account Rulesets Read or Account Rulesets Write or Logs Write or Logs Read | cursor, up to 50 | on    |
| `rulesets.zone.get` v1  | `GET /zones/{zone_id}/rulesets/{ruleset_id}` | Account Custom Error Rules Write or Account Custom Error Rules Read or Response Compression Write or Response Compression Read or Account Custom Pages Write or Account Custom Pages Read or Custom Pages Write or Custom Pages Read or Config Settings Write or Config Settings Read or Dynamic URL Redirects Write or Dynamic URL Redirects Read or Cache Settings Write or Cache Settings Read or Custom Errors Write or Custom Errors Read or Origin Write or Origin Read or Managed headers Write or Managed headers Read or Zone Transform Rules Write or Zone Transform Rules Read or Mass URL Redirects Write or Mass URL Redirects Read or Magic Firewall Write or Magic Firewall Read or L4 DDoS Managed Ruleset Write or L4 DDoS Managed Ruleset Read or HTTP DDoS Managed Ruleset Write or HTTP DDoS Managed Ruleset Read or Sanitize Write or Sanitize Read or Transform Rules Write or Transform Rules Read or Select Configuration Write or Select Configuration Read or Bot Management Write or Bot Management Read or Zone WAF Write or Zone WAF Read or Account WAF Write or Account WAF Read or Account Rulesets Read or Account Rulesets Write or Logs Write or Logs Read | single           | on    |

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

### inspect_worker_deployment

List a Worker's deployments and their share of traffic.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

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

Summarize Zero Trust Gateway rules, without people or selectors.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation               | Request                                    | Permission                          | Paging  | State |
| ----------------------- | ------------------------------------------ | ----------------------------------- | ------- | ----- |
| `gateway.rules.list` v1 | `GET /accounts/{account_id}/gateway/rules` | Zero Trust Read or Zero Trust Write | unpaged | on    |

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

### list_accounts

List the accounts assigned to this project.

|          |                                                                              |
| -------- | ---------------------------------------------------------------------------- |
| Version  | 1                                                                            |
| Risk     | `READ`                                                                       |
| Approval | none                                                                         |
| Scope    | project                                                                      |
| Live     | unavailable: `accounts.list` is off: the provider schema names no permission |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.   |
| Cursor   | yes, bound to the caller and the query                                       |
| Returns  | `items`                                                                      |

| Operation          | Request         | Permission | Paging         | State                                        |
| ------------------ | --------------- | ---------- | -------------- | -------------------------------------------- |
| `accounts.list` v1 | `GET /accounts` | not named  | page, up to 50 | off: the provider schema names no permission |

| Input    | Required |
| -------- | -------- |
| `limit`  | no       |
| `cursor` | no       |

```json
{}
```

### list_ai_gateways

List AI Gateways. Upstream credentials are left out.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                     | Request                                          | Permission                                                                                                             | Paging          | State |
| ----------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------- | ----- |
| `ai_gateway.gateways.list` v1 | `GET /accounts/{account_id}/ai-gateway/gateways` | AI Gateway Metadata Read or AI Search Index Engine or Auto Rag Write Run Engine or AI Gateway Write or AI Gateway Read | page, up to 100 | on    |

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

### list_audit_receipts

List this project's redacted activity receipts.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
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
| Live     | no adapter or grant yet                                                    |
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

List container applications.

|          |                                                                                             |
| -------- | ------------------------------------------------------------------------------------------- |
| Version  | 1                                                                                           |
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
| `limit`        | no       |
| `cursor`       | no       |

```json
{
  "accountAlias": "example"
}
```

### list_d1_databases

List the D1 databases assigned to this project.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation              | Request                                  | Permission                                                        | Paging            | State |
| ---------------------- | ---------------------------------------- | ----------------------------------------------------------------- | ----------------- | ----- |
| `d1.databases.list` v1 | `GET /accounts/{account_id}/d1/database` | D1 Metadata Read or AI Search Index Engine or D1 Read or D1 Write | page, up to 10000 | on    |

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

### list_dns_records

List a zone's assigned DNS records. Sensitive content is hidden.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation             | Request                            | Permission            | Paging              | State |
| --------------------- | ---------------------------------- | --------------------- | ------------------- | ----- |
| `dns.records.list` v1 | `GET /zones/{zone_id}/dns_records` | DNS Read or DNS Write | page, up to 5000000 | on    |

| Input       | Required |
| ----------- | -------- |
| `zoneAlias` | yes      |
| `types`     | no       |
| `limit`     | no       |
| `cursor`    | no       |

```json
{
  "zoneAlias": "example"
}
```

### list_kv_namespaces

List the KV namespaces assigned to this project.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation               | Request                                            | Permission                                                                              | Paging           | State |
| ----------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------- | ----- |
| `kv.namespaces.list` v1 | `GET /accounts/{account_id}/storage/kv/namespaces` | Workers KV Storage Metadata Read or Workers KV Storage Write or Workers KV Storage Read | page, up to 1000 | on    |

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

### list_pages_projects

List the Pages projects assigned to this project.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                | Request                                     | Permission                                       | Paging         | State |
| ------------------------ | ------------------------------------------- | ------------------------------------------------ | -------------- | ----- |
| `pages.projects.list` v1 | `GET /accounts/{account_id}/pages/projects` | Pages Metadata Read or Pages Read or Pages Write | page, up to 10 | on    |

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

### list_r2_buckets

List the R2 buckets assigned to this project.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation            | Request                                 | Permission                                                                                                                                     | Paging             | State |
| -------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ----- |
| `r2.buckets.list` v1 | `GET /accounts/{account_id}/r2/buckets` | Workers R2 Storage Metadata Read or AI Search Index Engine or Auto Rag Write Run Engine or Workers R2 Storage Write or Workers R2 Storage Read | cursor, up to 1000 | on    |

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

### list_resources

List the project's known resources of the given kinds.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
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

List Vectorize indexes with their dimensions and metric.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                   | Request                                           | Permission                                                     | Paging  | State |
| --------------------------- | ------------------------------------------------- | -------------------------------------------------------------- | ------- | ----- |
| `vectorize.indexes.list` v1 | `GET /accounts/{account_id}/vectorize/v2/indexes` | Auto Rag Write Run Engine or Vectorize Write or Vectorize Read | unpaged | on    |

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

### list_worker_builds

List a Worker's builds. Logs are not included.

|          |                                                                                              |
| -------- | -------------------------------------------------------------------------------------------- |
| Version  | 1                                                                                            |
| Risk     | `READ`                                                                                       |
| Approval | none                                                                                         |
| Scope    | resource                                                                                     |
| Live     | unavailable: `workers.builds.list` is off: the provider's sources name different permissions |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                   |
| Cursor   | yes, bound to the caller and the query                                                       |
| Returns  | `items`                                                                                      |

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

List the Workers assigned to this project.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                 | Request                                      | Permission                                                                                                                                                                                                                                                                                                 | Paging  | State |
| ------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----- |
| `workers.scripts.list` v1 | `GET /accounts/{account_id}/workers/scripts` | Workers Tail Read or Workers Scripts Write or Workers Scripts Read or Workers Admin or Workers Editor or Workers Content Read-Only or Workers Metadata Read-Only or Individual Workers Admin or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Metadata Read-Only | unpaged | on    |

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

### list_workers_ai_models

List the Workers AI model catalogue. Nothing is run.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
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

List Workflows definitions. No instances.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation           | Request                                | Permission                                                                                                                                                                                                                                                                                                 | Paging          | State |
| ------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----- |
| `workflows.list` v1 | `GET /accounts/{account_id}/workflows` | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Individual Workers Metadata Read-Only or Individual Workers Editor or Individual Workers Content Read-Only or Individual Workers Admin or Workers Tail Read or Workers Scripts Write or Workers Scripts Read | page, up to 100 | on    |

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

### list_zones

List the zones assigned to this project in one account.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | account                                                                    |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation       | Request      | Permission | Paging         | State |
| --------------- | ------------ | ---------- | -------------- | ----- |
| `zones.list` v1 | `GET /zones` | Zone Read  | page, up to 50 | on    |

| Input          | Required |
| -------------- | -------- |
| `accountAlias` | yes      |
| `limit`        | no       |
| `cursor`       | no       |
| `nameContains` | no       |

```json
{
  "accountAlias": "example"
}
```

### query_logs

Search one resource's logs by level and time.

|          |                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------- |
| Version  | 1                                                                                               |
| Risk     | `READ`                                                                                          |
| Approval | none                                                                                            |
| Scope    | resource                                                                                        |
| Live     | unavailable: `telemetry.events.query` is off: the provider's sources name different permissions |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`.                      |
| Cursor   | yes, bound to the caller and the query                                                          |
| Returns  | `items`                                                                                         |

| Operation                   | Request                                                             | Permission                                                                                                                           | Paging | State                                                  |
| --------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------ |
| `telemetry.events.query` v1 | `POST /accounts/{account_id}/workers/observability/telemetry/query` | Observability Write or Observability Read or Workers Metadata Read-Only or Workers Observability Write or Workers Observability Read | single | off: the provider's sources name different permissions |

| Input           | Required |
| --------------- | -------- |
| `resourceAlias` | yes      |
| `window`        | yes      |
| `level`         | no       |
| `limit`         | no       |
| `cursor`        | no       |

```json
{
  "resourceAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### query_queue_metrics

Read backlog, dead-letter and consumer metrics of one queue.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `window`, `series`                                                         |

| Operation               | Request                                                | Permission                                                                                                                                                                                         | Paging | State |
| ----------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----- |
| `queues.metrics.get` v1 | `GET /accounts/{account_id}/queues/{queue_id}/metrics` | Workers Metadata Read-Only or Workers Editor or Workers Content Read-Only or Workers Admin or Queues Metadata Read or Queues Write or Queues Read or Workers Scripts Write or Workers Scripts Read | single | on    |

| Input         | Required |
| ------------- | -------- |
| `queueAlias`  | yes      |
| `metricNames` | yes      |
| `window`      | yes      |

```json
{
  "queueAlias": "example",
  "metricNames": ["example"],
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### query_security_events

List a zone's security events. Visitor details are removed.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | zone                                                                       |
| Live     | unavailable: `graphql.security_events` is not in the manifest              |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | yes, bound to the caller and the query                                     |
| Returns  | `items`                                                                    |

| Operation                 | Request | Permission | Paging  | State               |
| ------------------------- | ------- | ---------- | ------- | ------------------- |
| `graphql.security_events` | unknown | unknown    | unknown | not in the manifest |

| Input        | Required |
| ------------ | -------- |
| `zoneAlias`  | yes      |
| `window`     | yes      |
| `eventKinds` | no       |
| `limit`      | no       |
| `cursor`     | no       |

```json
{
  "zoneAlias": "example",
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### query_worker_analytics

Read named metrics of one Worker over a time window.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | unavailable: `graphql.worker_metrics` is not in the manifest               |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `window`, `series`                                                         |

| Operation                | Request | Permission | Paging  | State               |
| ------------------------ | ------- | ---------- | ------- | ------------------- |
| `graphql.worker_metrics` | unknown | unknown    | unknown | not in the manifest |

| Input         | Required |
| ------------- | -------- |
| `workerAlias` | yes      |
| `metricNames` | yes      |
| `window`      | yes      |
| `granularity` | no       |

```json
{
  "workerAlias": "example",
  "metricNames": ["example"],
  "window": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-01-01T00:00:00.000Z"
  }
}
```

### rollback_worker

Plan a return to an earlier Worker version. Stored data is not rolled back.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `PLAN`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `planRef`, `planDigest`, `steps`, `impact`                                 |

Sends nothing. Local algorithm `change.plan.worker_rollback`.

| Input               | Required |
| ------------------- | -------- |
| `workerAlias`       | yes      |
| `knownVersionAlias` | yes      |
| `baselineRef`       | yes      |

```json
{
  "workerAlias": "example",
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
| Live     | no adapter or grant yet                                                    |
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
| Live     | no adapter or grant yet                                                    |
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

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | resource                                                                   |
| Live     | no adapter or grant yet                                                    |
| Retry    | Safe. The transport retries within the deadline and honours `Retry-After`. |
| Cursor   | no                                                                         |
| Returns  | `valid`, `diagnostics`                                                     |

Sends nothing. Local algorithm `change.validate`.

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

### verify_remediation

Check fresh evidence against a plan's expected result.

|          |                                                                            |
| -------- | -------------------------------------------------------------------------- |
| Version  | 1                                                                          |
| Risk     | `READ`                                                                     |
| Approval | none                                                                       |
| Scope    | project                                                                    |
| Live     | no adapter or grant yet                                                    |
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
