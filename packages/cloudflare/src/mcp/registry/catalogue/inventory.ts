import {
  alias,
  count,
  digest,
  flag,
  instant,
  items,
  list,
  object,
  oneOf,
  optional,
  orNull,
  page,
  read,
  ref,
  text,
} from "./build.ts";

const state = oneOf("configured", "observed", "unknown");
const summary = { alias, kind: text(40), name: text(120), state, observedAt: orNull(instant) };
const inAccount = { accountAlias: alias, ...optional(page) };
const pages = optional(page);
const edge = object({ kind: text(40), fromAlias: alias, toAlias: orNull(alias), state });

/** Accounts, zones and the project graph. #68, #77 and #82. */
export const scope = [
  read("list_accounts", "List the accounts assigned to this project.", {
    scope: "project",
    ops: ["accounts.list"],
    input: pages,
    output: items(summary),
  }),
  read("get_account", "Show one assigned account.", {
    scope: "account",
    ops: ["accounts.get"],
    input: { accountAlias: alias },
    output: object(summary),
  }),
  read("list_zones", "List the zones assigned to this project in one account.", {
    scope: "account",
    ops: ["zones.list"],
    input: { ...inAccount, "nameContains?": text(100) },
    output: items({ ...summary, status: text(40) }),
  }),
  read("get_zone", "Show one assigned zone.", {
    scope: "zone",
    ops: ["zones.get"],
    input: { zoneAlias: alias },
    output: object({ ...summary, status: text(40) }),
  }),
  read("list_resources", "List the project's known resources of the given kinds.", {
    scope: "project",
    local: "inventory.list",
    input: { "kinds?": list(text(40), 20), "scopeAlias?": alias, ...pages },
    output: items(summary),
  }),
  read("search_resources", "Search the project's known resources by name, kind or alias.", {
    scope: "project",
    local: "inventory.search",
    input: { query: text(200), "kinds?": list(text(40), 20), ...pages },
    output: items(summary),
  }),
  read("get_resource_details", "Show one resource and what it is connected to.", {
    scope: "resource",
    local: "inventory.details",
    input: { resourceAlias: alias, "includeEdges?": flag },
    output: object({ resource: object(summary), edges: list(edge) }),
  }),
  read("compare_inventory", "Compare the current inventory with an earlier snapshot.", {
    scope: "project",
    local: "inventory.compare",
    input: { baselineRef: ref },
    output: object({
      added: list(alias),
      removed: list(alias),
      changed: list(alias),
      unknown: list(alias),
    }),
  }),
];

const binding = object({ name: text(100), kind: text(40), targetAlias: orNull(alias), state });
const deployment = {
  versionAlias: alias,
  createdAt: instant,
  trafficPercent: orNull({ type: "number" }),
  sourceCommit: orNull(text(40)),
};
const build = {
  buildRef: ref,
  status: oneOf("queued", "running", "success", "failure", "cancelled", "unknown"),
  createdAt: instant,
  sourceCommit: orNull(text(40)),
};

/** Workers, Pages and builds. #78. */
export const compute = [
  read("list_workers", "List the Workers assigned to this project.", {
    scope: "account",
    ops: ["workers.scripts.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("get_worker", "Show one Worker's metadata. Source code is not included.", {
    scope: "resource",
    ops: ["workers.scripts.settings.get", "workers.scripts.versions.list"],
    input: { workerAlias: alias },
    output: object({ ...summary, latestVersionAlias: orNull(alias), handlers: list(text(40), 20) }),
  }),
  read("get_worker_configuration", "Show a Worker's bindings and settings, without any values.", {
    scope: "resource",
    ops: ["workers.scripts.settings.get", "workers.domains.list", "workers.routes.list"],
    input: { workerAlias: alias },
    output: object({
      workerAlias: alias,
      compatibilityDate: orNull(text(10)),
      compatibilityFlags: list(text(80), 50),
      bindings: list(binding),
      routes: list(text(255)),
    }),
  }),
  read("inspect_worker_deployment", "List a Worker's deployments and their share of traffic.", {
    scope: "resource",
    ops: ["workers.scripts.deployments.list", "workers.scripts.versions.list"],
    input: { workerAlias: alias, ...pages },
    output: items(deployment),
  }),
  read("list_pages_projects", "List the Pages projects assigned to this project.", {
    scope: "account",
    ops: ["pages.projects.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("inspect_pages_deployments", "List the deployments of one Pages project.", {
    scope: "resource",
    ops: ["pages.deployments.list"],
    input: { pagesAlias: alias, ...pages },
    output: items({ ...build, environmentName: oneOf("production", "preview", "unknown") }),
  }),
  read("list_worker_builds", "List a Worker's builds. Logs are not included.", {
    scope: "resource",
    ops: ["builds.list"],
    input: { workerAlias: alias, ...pages },
    output: items(build),
  }),
];

const column = object({ name: text(120), type: text(60), nullable: flag });

/** Storage and queues, metadata only. #79. */
export const storage = [
  read("list_d1_databases", "List the D1 databases assigned to this project.", {
    scope: "account",
    ops: ["d1.databases.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("inspect_d1_database", "Show one D1 database's size and table count.", {
    scope: "resource",
    ops: ["d1.databases.get"],
    input: { databaseAlias: alias },
    output: object({ ...summary, sizeBytes: orNull(count), tableCount: orNull(count) }),
  }),
  read("inspect_d1_schema", "Show the tables, columns and indexes of a D1 database. No rows.", {
    scope: "resource",
    ops: ["d1.schema.query"],
    input: { databaseAlias: alias },
    output: object({
      tables: list(object({ name: text(120), columns: list(column), indexes: list(text(120)) })),
    }),
  }),
  read("list_r2_buckets", "List the R2 buckets assigned to this project.", {
    scope: "account",
    ops: ["r2.buckets.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("inspect_r2_bucket", "Show an R2 bucket and a page of object metadata. No content.", {
    scope: "resource",
    ops: ["r2.buckets.get", "r2.objects.list"],
    input: { bucketAlias: alias, "prefix?": text(200), ...pages },
    output: object({
      bucket: object(summary),
      objects: list(object({ keyDigest: digest, sizeBytes: count, uploadedAt: instant })),
    }),
  }),
  read("list_kv_namespaces", "List the KV namespaces assigned to this project.", {
    scope: "account",
    ops: ["kv.namespaces.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("inspect_queue", "Show a queue, its consumers and its dead-letter queue. No messages.", {
    scope: "resource",
    ops: ["queues.get", "queues.consumers.list"],
    input: { queueAlias: alias },
    output: object({
      ...summary,
      deadLetterAlias: orNull(alias),
      consumers: list(
        object({
          workerAlias: orNull(alias),
          batchSize: orNull(count),
          maxRetries: orNull(count),
          maxConcurrency: orNull(count),
        }),
        20,
      ),
    }),
  }),
  read("inspect_durable_object", "Show one Durable Object namespace. No stored objects.", {
    scope: "resource",
    ops: ["durable_objects.namespaces.list"],
    input: { namespaceAlias: alias },
    output: object({ ...summary, workerAlias: orNull(alias), className: orNull(text(120)) }),
  }),
];

/** Services that a plan may not include. #80. */
export const optionalServices = [
  read("list_vectorize_indexes", "List Vectorize indexes with their dimensions and metric.", {
    scope: "account",
    ops: ["vectorize.indexes.list"],
    input: inAccount,
    output: items({ ...summary, dimensions: orNull(count), metric: orNull(text(20)) }),
  }),
  read("list_workers_ai_models", "List the Workers AI model catalogue. Nothing is run.", {
    scope: "account",
    ops: ["ai.models.search"],
    input: inAccount,
    output: items({ model: text(160), task: text(80) }),
  }),
  read("list_ai_gateways", "List AI Gateways. Upstream credentials are left out.", {
    scope: "account",
    ops: ["ai_gateway.gateways.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("list_workflows", "List Workflows definitions. No instances.", {
    scope: "account",
    ops: ["workflows.list"],
    input: inAccount,
    output: items(summary),
  }),
  read("list_containers", "List container applications.", {
    scope: "account",
    ops: ["containers.applications.list"],
    input: inAccount,
    output: items(summary),
  }),
];

const rule = { ruleAlias: alias, phase: text(80), action: text(40), enabled: flag };

/** DNS and protection settings. #81. */
export const network = [
  read("list_dns_records", "List a zone's assigned DNS records. Sensitive content is hidden.", {
    scope: "zone",
    ops: ["dns.records.list"],
    input: { zoneAlias: alias, "types?": list(text(10), 20), ...pages },
    output: items({ alias, type: text(10), proxied: orNull(flag), ttl: count }),
  }),
  read("inspect_dns_record", "Show one assigned DNS record. Sensitive content is hidden.", {
    scope: "resource",
    ops: ["dns.records.get"],
    input: { recordAlias: alias },
    output: object({
      alias,
      type: text(10),
      content: orNull(text(255)),
      proxied: orNull(flag),
      ttl: count,
    }),
  }),
  read("inspect_tls_configuration", "Show a zone's TLS settings.", {
    scope: "zone",
    ops: ["zones.settings.get"],
    input: { zoneAlias: alias },
    output: object({ settings: list(object({ setting: text(60), value: text(120) }), 40) }),
  }),
  read("inspect_waf_rules", "Summarize a zone's WAF rules. Expressions are left out.", {
    scope: "zone",
    ops: ["rulesets.list", "rulesets.get"],
    input: { zoneAlias: alias, ...pages },
    output: items(rule),
  }),
  read("inspect_access_policies", "Summarize Access applications and policies, without people.", {
    scope: "account",
    ops: ["access.apps.list", "access.policies.list"],
    input: inAccount,
    output: items({ appAlias: alias, policyCount: count, decisions: list(text(30), 20) }),
  }),
  read("inspect_api_security", "Show a zone's API Shield configuration.", {
    scope: "zone",
    ops: ["api_gateway.configuration.get", "api_gateway.operations.list"],
    input: { zoneAlias: alias, ...pages },
    output: object({ enabled: orNull(flag), operationCount: orNull(count) }),
  }),
  read("inspect_zero_trust", "Summarize Zero Trust Gateway rules, without people or selectors.", {
    scope: "account",
    ops: ["gateway.rules.list"],
    input: inAccount,
    output: items(rule),
  }),
];
