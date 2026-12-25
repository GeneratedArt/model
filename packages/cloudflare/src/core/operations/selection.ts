import type { Confinement } from "./manifest.ts";
import type { DATA_CLASSES, OperationDescriptor, ResourceKind, Risk } from "../contracts/index.ts";

/**
 * What a reviewer decided about one provider operation. Everything the provider's schema can
 * say, such as permissions and paging, comes from the pinned schema instead.
 */
export interface Selection {
  readonly id: string;
  readonly version: number;
  readonly method: NonNullable<OperationDescriptor["method"]>;
  readonly path: string;
  readonly risk: Risk;
  readonly targetKind: ResourceKind | null;
  readonly dataClass: (typeof DATA_CLASSES)[number];
  /** Whether it returns a list. Only then may it have paging parameters. */
  readonly list: boolean;
  /** Query parameters a caller may set. All others are refused. Paging is not one of them. */
  readonly query: readonly string[];
  /** The largest page, if the schema does not say and a reviewer knows. Null otherwise. */
  readonly maxPageSize: number | null;
  /** Items one call may return, for a list whose pages the provider sizes. Null for the usual. */
  readonly maxItems: number | null;
  /** Top-level fields a caller may set in the body. */
  readonly bodyFields: readonly string[];
  /** Fields of the body that are always sent like this. Without `bodyFields` they are all of it. */
  readonly fixedBody: Readonly<Record<string, unknown>> | null;
  /** The reviewer confirmed that no permission is needed. The schema must not name one. */
  readonly anyToken: boolean;
  /** Keeps a query over a whole account to the target. */
  readonly confine: Confinement | null;
  /** Why a reviewer turned it off. Null if nothing speaks against it. */
  readonly disabled: string | null;
}

type Options = Partial<
  Omit<Selection, "id" | "version" | "method" | "path" | "risk" | "targetKind" | "list">
>;

const ACCOUNT = "/accounts/{account_id}";
const ZONE = "/zones/{zone_id}";
const SCRIPT = `${ACCOUNT}/workers/scripts/{script_name}`;
const D1 = `${ACCOUNT}/d1/database`;
const R2 = `${ACCOUNT}/r2/buckets`;
const KV = `${ACCOUNT}/storage/kv/namespaces`;
const QUEUES = `${ACCOUNT}/queues`;

function define(
  risk: Risk,
  list: boolean,
  [id, method, path, targetKind]: readonly [
    string,
    Selection["method"],
    string,
    ResourceKind | null,
  ],
  {
    dataClass = "metadata",
    query = [],
    maxPageSize = null,
    maxItems = null,
    bodyFields = [],
    fixedBody = null,
    anyToken = false,
    confine = null,
    disabled = null,
  }: Options = {},
): Selection {
  const what = { id, version: 1, method, path, risk, targetKind, dataClass, list };
  const limits = { maxPageSize, maxItems };
  return { ...what, query, ...limits, bodyFields, fixedBody, anyToken, confine, disabled };
}

const list = (id: string, path: string, options?: Options, method: "GET" | "POST" = "GET") =>
  define("READ", true, [id, method, path, null], options);
/** A list below one resource, such as the versions of a Worker. */
const listOf = (id: string, path: string, kind: ResourceKind, options?: Options) =>
  define("READ", true, [id, "GET", path, kind], options);
const get = (id: string, path: string, kind: ResourceKind | null, options?: Options) =>
  define("READ", false, [id, "GET", path, kind], options);
const change = (
  risk: "DEV_WRITE" | "HIGH" | "DESTRUCTIVE",
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  id: string,
  path: string,
  kind: ResourceKind,
  bodyFields: readonly string[] = [],
  options: Options = {},
) =>
  define(risk, false, [id, method, path, kind], {
    dataClass: "configuration",
    bodyFields,
    ...options,
  });

const configuration = { dataClass: "configuration" } as const;
const content = { dataClass: "content" } as const;

/** Off until somebody asked the provider which one is right. */
const UNCLEAR = { disabled: "the provider's sources name different permissions" } as const;

/** Names, columns and indexes only. It can read no row and takes no input. */
const D1_SCHEMA_SQL =
  "SELECT m.name AS object, m.type AS kind, m.tbl_name AS parent, c.name AS column_name, " +
  "c.type AS column_type, c.pk AS primary_key FROM sqlite_schema m " +
  "LEFT JOIN pragma_table_info(m.name) c " +
  "WHERE m.type IN ('table', 'index') AND m.name NOT LIKE 'sqlite_%' " +
  "AND m.name NOT LIKE '_cf_%' ORDER BY m.name, c.cid LIMIT 2000";

const DNS_FIELDS = ["type", "name", "content", "data", "ttl", "proxied", "priority", "comment"];
const QUEUE_CONSUMER_FIELDS = ["type", "script_name", "dead_letter_queue", "settings"];
const ACCESS_POLICY_FIELDS = [
  ...["name", "decision", "include", "exclude", "require"],
  ...["precedence", "session_duration"],
];

/** Every provider operation the connector knows. Nothing outside this list can be called. */
export const SELECTIONS: readonly Selection[] = [
  // Accounts, zones and tokens
  list("accounts.list", "/accounts"),
  get("accounts.get", ACCOUNT, null),
  list("zones.list", "/zones", { query: ["name", "status"] }),
  get("zones.get", ZONE, "zone"),
  get("tokens.account.verify", `${ACCOUNT}/tokens/verify`, null, { anyToken: true }),
  get("tokens.user.verify", "/user/tokens/verify", null, { anyToken: true }),
  list("tokens.permission_groups.list", `${ACCOUNT}/tokens/permission_groups`),
  get("tokens.account.get", `${ACCOUNT}/tokens/{token_id}`, "api_token"),
  list("audit_logs.list", `${ACCOUNT}/logs/audit`, { ...content, query: ["since", "before"] }),

  // Workers, Builds and Pages
  list("workers.scripts.list", `${ACCOUNT}/workers/scripts`),
  get("workers.settings.get", `${SCRIPT}/settings`, "worker", configuration),
  get("workers.script_settings.get", `${SCRIPT}/script-settings`, "worker", configuration),
  get("workers.schedules.get", `${SCRIPT}/schedules`, "worker", configuration),
  listOf("workers.versions.list", `${SCRIPT}/versions`, "worker"),
  get("workers.versions.get", `${SCRIPT}/versions/{version_id}`, "worker_version", configuration),
  listOf("workers.deployments.list", `${SCRIPT}/deployments`, "worker"),
  listOf("workers.secrets.list", `${SCRIPT}/secrets`, "worker", content),
  list("workers.domains.list", `${ACCOUNT}/workers/domains`, { query: ["service", "hostname"] }),
  list("workers.routes.list", `${ZONE}/workers/routes`),
  list("durable_objects.namespaces.list", `${ACCOUNT}/workers/durable_objects/namespaces`),
  listOf(
    "workers.builds.list",
    `${ACCOUNT}/builds/workers/{external_script_id}/builds`,
    "worker_build",
    UNCLEAR,
  ),
  // The answer has the variables of the build and the commit message.
  get("workers.builds.get", `${ACCOUNT}/builds/builds/{build_uuid}`, "worker_build", {
    ...content,
    ...UNCLEAR,
  }),
  // An item is one line. In small steps, each call would load the same page of the log again.
  listOf("workers.builds.logs.list", `${ACCOUNT}/builds/builds/{build_uuid}/logs`, "worker_build", {
    maxItems: 10_000,
    ...content,
    ...UNCLEAR,
  }),
  list("pages.projects.list", `${ACCOUNT}/pages/projects`),
  listOf(
    "pages.deployments.list",
    `${ACCOUNT}/pages/projects/{project_name}/deployments`,
    "pages_project",
    // The provider refuses more, although the schema does not say so.
    { query: ["env"], maxPageSize: 25 },
  ),

  // Storage and messaging
  list("d1.databases.list", D1, { query: ["name"] }),
  get("d1.databases.get", `${D1}/{database_id}`, "d1_database"),
  get("d1.bookmark.get", `${D1}/{database_id}/time_travel/bookmark`, "d1_database", {
    query: ["timestamp"],
  }),
  // The provider has no metadata endpoint for the schema, so this query is fixed.
  define("READ", false, ["d1.schema.inspect", "POST", `${D1}/{database_id}/query`, "d1_database"], {
    dataClass: "configuration",
    fixedBody: { sql: D1_SCHEMA_SQL },
  }),
  list("r2.buckets.list", R2, { query: ["name_contains"] }),
  get("r2.buckets.get", `${R2}/{bucket_name}`, "r2_bucket"),
  get("r2.lifecycle.get", `${R2}/{bucket_name}/lifecycle`, "r2_bucket", configuration),
  get("r2.public_access.get", `${R2}/{bucket_name}/domains/managed`, "r2_bucket", configuration),
  listOf(
    "r2.custom_domains.list",
    `${R2}/{bucket_name}/domains/custom`,
    "r2_bucket",
    configuration,
  ),
  list("kv.namespaces.list", KV),
  get("kv.namespaces.get", `${KV}/{namespace_id}`, "kv_namespace"),
  list("queues.list", QUEUES),
  get("queues.get", `${QUEUES}/{queue_id}`, "queue"),
  get("queues.metrics.get", `${QUEUES}/{queue_id}/metrics`, "queue"),
  listOf("queues.consumers.list", `${QUEUES}/{queue_id}/consumers`, "queue"),

  // AI, workflows and containers
  list("workflows.list", `${ACCOUNT}/workflows`),
  list("vectorize.indexes.list", `${ACCOUNT}/vectorize/v2/indexes`),
  list("ai.models.search", `${ACCOUNT}/ai/models/search`),
  list("ai_gateway.gateways.list", `${ACCOUNT}/ai-gateway/gateways`),
  list("containers.applications.list", `${ACCOUNT}/containers/applications`),

  // Network and security
  list("dns.records.list", `${ZONE}/dns_records`, { ...content, query: ["type", "name.exact"] }),
  get("dns.records.get", `${ZONE}/dns_records/{dns_record_id}`, "dns_record", content),
  get("zones.settings.get", `${ZONE}/settings/{setting_id}`, "zone_setting", configuration),
  list("rulesets.zone.list", `${ZONE}/rulesets`, configuration),
  get("rulesets.zone.get", `${ZONE}/rulesets/{ruleset_id}`, "ruleset", content),
  list("rulesets.account.list", `${ACCOUNT}/rulesets`, configuration),
  get("rulesets.account.get", `${ACCOUNT}/rulesets/{ruleset_id}`, "ruleset", content),
  list("access.apps.list", `${ACCOUNT}/access/apps`, configuration),
  listOf("access.policies.list", `${ACCOUNT}/access/apps/{app_id}/policies`, "access_app", content),
  get(
    "access.policies.get",
    `${ACCOUNT}/access/apps/{app_id}/policies/{policy_id}`,
    "access_policy",
    content,
  ),
  get("api_shield.configuration.get", `${ZONE}/api_gateway/configuration`, null, configuration),
  list("api_shield.operations.list", `${ZONE}/api_gateway/operations`, configuration),
  list("gateway.rules.list", `${ACCOUNT}/gateway/rules`, content),
  list("health_checks.list", `${ZONE}/healthchecks`, configuration),
  get("health_checks.get", `${ZONE}/healthchecks/{healthcheck_id}`, "health_check", configuration),

  // Logs and cost
  define(
    "READ",
    false,
    [
      "telemetry.events.query",
      "POST",
      `${ACCOUNT}/workers/observability/telemetry/query`,
      "worker",
    ],
    {
      ...{ ...content, ...UNCLEAR },
      bodyFields: [
        ...["queryId", "timeframe", "parameters", "view", "limit"],
        ...["offset", "offsetDirection"],
      ],
      // Otherwise the provider stores the results, and a read would leave something behind.
      fixedBody: { dry: true },
      // The provider asks for exactly these two filters to keep tenants apart.
      confine: {
        parameters: [
          ...["calculations", "filterCombination", "filters", "groupBys", "havings"],
          ...["limit", "needle", "orderBy"],
        ],
        equals: { dataset: "cloudflare-workers" },
        targetKey: "$metadata.service",
        targetId: "script_name",
        // Traces and agents also show what other Workers did.
        views: ["events", "calculations", "invocations"],
      },
    },
  ),
  get("billing.usage.get", `${ACCOUNT}/billing/usage`, null, {
    query: ["metrics", "since", "until", "time_delta", "limit"],
  }),
  // Reads quantities or rated cost. It is a POST only because the filter is in the body.
  define("READ", false, ["billing.usage.query", "POST", `${ACCOUNT}/billable/usage`, null], {
    bodyFields: ["Metric", "Granularity", "TimePeriod", "GroupBy", "FilterBy"],
  }),
  list("billing.subscriptions.list", `${ACCOUNT}/subscriptions`),

  // Worker changes
  change(
    "DEV_WRITE",
    "POST",
    "workers.versions.create",
    `${SCRIPT}/versions`,
    "worker",
    ["metadata", "files"],
    { query: ["bindings_inherit"] },
  ),
  change("DEV_WRITE", "POST", "workers.deployments.create", `${SCRIPT}/deployments`, "worker", [
    "strategy",
    "versions",
    "annotations",
  ]),
  change("DEV_WRITE", "PATCH", "workers.settings.update", `${SCRIPT}/settings`, "worker", [
    "settings",
  ]),
  change("HIGH", "PUT", "workers.secrets.put", `${SCRIPT}/secrets`, "worker", ["name", "type"], {
    dataClass: "secret",
  }),
  change("DESTRUCTIVE", "DELETE", "workers.scripts.delete", SCRIPT, "worker"),

  // Storage and messaging changes
  change("DEV_WRITE", "POST", "d1.databases.create", D1, "d1_database", [
    "name",
    "primary_location_hint",
  ]),
  change("DEV_WRITE", "PATCH", "d1.databases.update", `${D1}/{database_id}`, "d1_database", [
    "read_replication",
  ]),
  change(
    "DESTRUCTIVE",
    "POST",
    "d1.restore",
    `${D1}/{database_id}/time_travel/restore`,
    "d1_database",
    [],
    { query: ["bookmark"] },
  ),
  change("DESTRUCTIVE", "DELETE", "d1.databases.delete", `${D1}/{database_id}`, "d1_database"),
  change("DEV_WRITE", "POST", "r2.buckets.create", R2, "r2_bucket", [
    "name",
    "locationHint",
    "storageClass",
  ]),
  change("HIGH", "PUT", "r2.lifecycle.update", `${R2}/{bucket_name}/lifecycle`, "r2_bucket", [
    "rules",
  ]),
  change(
    "HIGH",
    "PUT",
    "r2.public_access.update",
    `${R2}/{bucket_name}/domains/managed`,
    "r2_bucket",
    ["enabled"],
  ),
  change("DESTRUCTIVE", "DELETE", "r2.buckets.delete", `${R2}/{bucket_name}`, "r2_bucket"),
  change("DEV_WRITE", "POST", "kv.namespaces.create", KV, "kv_namespace", ["title"]),
  change("DEV_WRITE", "PUT", "kv.namespaces.rename", `${KV}/{namespace_id}`, "kv_namespace", [
    "title",
  ]),
  change("DESTRUCTIVE", "DELETE", "kv.namespaces.delete", `${KV}/{namespace_id}`, "kv_namespace"),
  change("DEV_WRITE", "POST", "queues.create", QUEUES, "queue", ["queue_name", "settings"]),
  change("DEV_WRITE", "PATCH", "queues.update", `${QUEUES}/{queue_id}`, "queue", ["settings"]),
  change("DESTRUCTIVE", "DELETE", "queues.delete", `${QUEUES}/{queue_id}`, "queue"),
  change(
    "DEV_WRITE",
    "POST",
    "queues.consumers.create",
    `${QUEUES}/{queue_id}/consumers`,
    "queue",
    QUEUE_CONSUMER_FIELDS,
  ),
  change(
    "DEV_WRITE",
    "PUT",
    "queues.consumers.update",
    `${QUEUES}/{queue_id}/consumers/{consumer_id}`,
    "queue_consumer",
    QUEUE_CONSUMER_FIELDS,
  ),

  // Network and security changes. All of them need the owner.
  change("HIGH", "POST", "dns.records.create", `${ZONE}/dns_records`, "dns_record", DNS_FIELDS),
  change(
    "HIGH",
    "PATCH",
    "dns.records.update",
    `${ZONE}/dns_records/{dns_record_id}`,
    "dns_record",
    DNS_FIELDS,
  ),
  change(
    "DESTRUCTIVE",
    "DELETE",
    "dns.records.delete",
    `${ZONE}/dns_records/{dns_record_id}`,
    "dns_record",
  ),
  change("HIGH", "POST", "workers.routes.create", `${ZONE}/workers/routes`, "worker_route", [
    "pattern",
    "script",
  ]),
  change(
    "HIGH",
    "PUT",
    "workers.routes.update",
    `${ZONE}/workers/routes/{route_id}`,
    "worker_route",
    ["pattern", "script"],
  ),
  change(
    "DESTRUCTIVE",
    "DELETE",
    "workers.routes.delete",
    `${ZONE}/workers/routes/{route_id}`,
    "worker_route",
  ),
  change("HIGH", "PUT", "workers.domains.attach", `${ACCOUNT}/workers/domains`, "worker_domain", [
    "hostname",
    "service",
    "zone_id",
  ]),
  change(
    "DESTRUCTIVE",
    "DELETE",
    "workers.domains.detach",
    `${ACCOUNT}/workers/domains/{domain_id}`,
    "worker_domain",
  ),
  change(
    "HIGH",
    "PATCH",
    "zones.settings.update",
    `${ZONE}/settings/{setting_id}`,
    "zone_setting",
    ["value"],
  ),
  // Adds one rule. Replacing the whole list could undo what somebody else just added.
  change(
    "HIGH",
    "POST",
    "rulesets.zone.rules.create",
    `${ZONE}/rulesets/{ruleset_id}/rules`,
    "ruleset",
    ["ref", "description", "expression", "action", "enabled"],
  ),
  change("HIGH", "PUT", "rulesets.zone.update", `${ZONE}/rulesets/{ruleset_id}`, "ruleset", [
    "description",
    "rules",
  ]),
  change(
    "HIGH",
    "PUT",
    "access.policies.update",
    `${ACCOUNT}/access/apps/{app_id}/policies/{policy_id}`,
    "access_policy",
    ACCESS_POLICY_FIELDS,
  ),
  change(
    "HIGH",
    "PUT",
    "api_shield.configuration.update",
    `${ZONE}/api_gateway/configuration`,
    "api_shield",
    ["auth_id_characteristics"],
  ),
];
