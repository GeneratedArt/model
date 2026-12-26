import { type JsonObject, isObject, text } from "./json.ts";
import {
  ApiError,
  type Call,
  CORE_ROUTES,
  type Paging,
  type Route,
  WORD,
  activeBindings,
  array,
  at,
  boolean,
  change,
  documents,
  instant,
  latest,
  latestAll,
  list,
  need,
  object,
  pages,
  param,
  read,
  replaceBindings,
  string,
  value,
  write,
} from "./routes.ts";
import { isQueueSettings } from "./values.ts";
import { HOSTILE_TEXT, SECRET_MARK } from "./seed.ts";

// Operations that the core lanes do not need, but that the connector's manifest offers.

const A = "/accounts/{account_id}";
const Z = "/zones/{zone_id}";
const GONE = [990_600, "The resource does not exist."] as const;

const items = (call: Call, collection: string) => list(documents(call, "item", collection));
const one = (call: Call, collection: string, name: string) =>
  value(need(call, "item", collection, param(call, name), ...GONE).document);

/** The first app has policies of its own. All others share one that can be reused. */
function policiesOf(call: Call): string {
  const app = need(call, "item", "access_app", param(call, "app"), ...GONE).document;
  return app["name"] === "studio-00" ? "access_policy" : "access_shared_policy";
}

/** The parent must exist, so that a list below nothing is an error and not an empty list. */
function below(call: Call, kind: "worker" | "queue", key: string): void {
  need(call, kind, "", param(call, key), ...GONE);
}

function remove(call: Call, kind: "worker_route" | "worker_domain", parent: string, key: string) {
  const address = at(call, kind, parent, key);
  if (call.store.latest(address) === undefined) throw new ApiError(404, ...GONE);
  return change(() => {
    call.store.put(address, null);
    return { id: key };
  });
}

function rulesetsPaging(): Paging {
  return {
    ...{ style: "cursor", items: null, size: "per_page", next: "cursors.after" },
    ...{ fallback: 50, least: 1, most: 50 },
  };
}

const security: readonly Route[] = [
  read(
    "access.apps.list",
    `${A}/access/apps`,
    "access:read",
    (c) => items(c, "access_app"),
    pages(25, 1000),
  ),
  read(
    "access.policies.list",
    `${A}/access/apps/{app}/policies`,
    "access:read",
    (call) => items(call, policiesOf(call)),
    pages(25, 1000),
  ),
  read("access.policies.get", `${A}/access/apps/{app}/policies/{policy}`, "access:read", (call) => {
    return one(call, policiesOf(call), "policy");
  }),
  write(
    "access.policies.update",
    "PUT",
    `${A}/access/apps/{app}/policies/{policy}`,
    "access:write",
    {
      name: string,
      decision: (json) => ["allow", "deny", "bypass", "non_identity"].some((one) => one === json),
      include: array,
      "exclude?": array,
      "require?": array,
      "precedence?": (json) => Number.isInteger(json),
      "session_duration?": string,
    },
    (call) => {
      const id = param(call, "policy");
      const collection = policiesOf(call);
      const old = latest(call, "item", collection, id);
      if (old === undefined) throw new ApiError(404, ...GONE);
      return change(() => {
        const next = { ...old, ...call.body, updated_at: instant(call) };
        call.store.put(at(call, "item", collection, id), next);
        return next;
      });
    },
  ),
  read("gateway.rules.list", `${A}/gateway/rules`, "zero_trust:read", (call) =>
    items(call, "gateway_rule"),
  ),
  read(
    "rulesets.zone.list",
    `${Z}/rulesets`,
    "waf:read",
    // The list leaves the rules out. They need a second request.
    (call) => list(documents(call, "ruleset", call.zone?.id ?? "").map(withoutRules)),
    rulesetsPaging(),
  ),
  read("rulesets.zone.get", `${Z}/rulesets/{ruleset}`, "waf:read", (call) =>
    value(need(call, "ruleset", call.zone?.id ?? "", param(call, "ruleset"), ...GONE).document),
  ),
  write(
    "rulesets.zone.update",
    "PUT",
    `${Z}/rulesets/{ruleset}`,
    "waf:write",
    { rules: array, "description?": string },
    (call) => {
      const zone = call.zone?.id ?? "";
      const id = param(call, "ruleset");
      const old = latest(call, "ruleset", zone, id);
      if (old === undefined) throw new ApiError(404, ...GONE);
      return change(() => {
        const version = String(Number(old["version"]) + 1);
        const next = { ...old, ...call.body, version, last_updated: instant(call) };
        call.store.put(at(call, "ruleset", zone, id), next);
        return next;
      });
    },
  ),
  write(
    "rulesets.zone.rules.create",
    "POST",
    `${Z}/rulesets/{ruleset}/rules`,
    "waf:write",
    {
      ...{ expression: string, action: string, "description?": string },
      ...{ "enabled?": boolean, "ref?": string, "action_parameters?": object, "position?": object },
      ...{ "logging?": object, "ratelimit?": object },
    },
    (call) => {
      const zone = call.zone?.id ?? "";
      const id = param(call, "ruleset");
      const old = latest(call, "ruleset", zone, id);
      if (old === undefined) throw new ApiError(404, ...GONE);
      const rules = Array.isArray(old["rules"]) ? old["rules"] : [];
      const { position, ...rule } = call.body;
      // The mock does not know where a rule would go, so it does not pretend to.
      if (position !== undefined) throw new ApiError(400, 990_603, "No position in this mock.");
      const taken = rules.some((one) => isObject(one) && one["ref"] === rule["ref"]);
      if (rule["ref"] !== undefined && taken)
        throw new ApiError(400, 990_604, "The rule reference is in use.");
      return change(() => {
        const version = String(Number(old["version"]) + 1);
        const made = call.newId("hex");
        const added = { enabled: true, ref: made, ...rule, id: made, version: "1" };
        const next = { ...old, version, last_updated: instant(call), rules: [...rules, added] };
        call.store.put(at(call, "ruleset", zone, id), next);
        // The provider answers with the whole ruleset, not with the rule alone.
        return next;
      });
    },
  ),
  read(
    "rulesets.account.list",
    `${A}/rulesets`,
    "waf:read",
    (call) => items(call, "account_ruleset"),
    rulesetsPaging(),
  ),
  read("rulesets.account.get", `${A}/rulesets/{ruleset}`, "waf:read", (call) =>
    one(call, "account_ruleset", "ruleset"),
  ),
  read(
    "api_shield.configuration.get",
    `${Z}/api_gateway/configuration`,
    "api_shield:read",
    (call) => value(shield(call)),
  ),
  write(
    "api_shield.configuration.update",
    "PUT",
    `${Z}/api_gateway/configuration`,
    "api_shield:write",
    { auth_id_characteristics: array },
    (call) =>
      change(() => {
        const key = call.zone?.id ?? "";
        call.store.put(at(call, "item", "api_shield", key), { ...call.body });
        return { ...call.body };
      }),
  ),
  read(
    "api_shield.operations.list",
    `${Z}/api_gateway/operations`,
    "api_shield:read",
    (call) => items(call, "api_operation"),
    pages(20, 50, null, 5),
  ),
  read(
    "health_checks.list",
    `${Z}/healthchecks`,
    "health_checks:read",
    (call) => items(call, "health_check"),
    pages(25, 1000, null, 5),
  ),
  read("health_checks.get", `${Z}/healthchecks/{check}`, "health_checks:read", (call) =>
    one(call, "health_check", "check"),
  ),
  read("tokens.permission_groups.list", `${A}/tokens/permission_groups`, "api_tokens:read", (c) =>
    items(c, "permission_group"),
  ),
  read("tokens.account.get", `${A}/tokens/{token}`, "api_tokens:read", (call) =>
    one(call, "api_token", "token"),
  ),
];

function withoutRules(ruleset: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(ruleset).filter(([key]) => key !== "rules"));
}

function shield(call: Call): JsonObject {
  const stored = call.store.read(at(call, "item", "api_shield", call.zone?.id ?? ""), call.age);
  return stored?.document ?? { auth_id_characteristics: [] };
}

const compute: readonly Route[] = [
  read(
    "workers.schedules.get",
    `${A}/workers/scripts/{script}/schedules`,
    "workers_scripts:read",
    (call) => {
      below(call, "worker", "script");
      const daily = param(call, "script") === "gallery-index";
      return value({ schedules: daily ? [{ cron: "0 3 * * *", created_on: instant(call) }] : [] });
    },
  ),
  read(
    "workers.script_settings.get",
    `${A}/workers/scripts/{script}/script-settings`,
    "workers_scripts:read",
    (call) => {
      const { document } = need(call, "worker", "", param(call, "script"), ...GONE);
      return value({
        logpush: document["logpush"] ?? false,
        observability: document["observability"] ?? null,
        tags: [],
        tail_consumers: null,
      });
    },
  ),
  write(
    "workers.secrets.put",
    "PUT",
    `${A}/workers/scripts/{script}/secrets`,
    "workers_scripts:write",
    { name: string, type: (json) => json === "secret_text", text: string },
    (call) => {
      const worker = param(call, "script");
      if (latest(call, "worker", "", worker) === undefined) throw new ApiError(404, ...GONE);
      return change(() => {
        // The value is dropped here, so that no fixture or report can hold it.
        const secret = { name: call.body["name"] ?? "", type: "secret_text" };
        const others = activeBindings(call, worker).filter(({ name }) => name !== secret.name);
        replaceBindings(call, worker, [...others, secret]);
        return secret;
      });
    },
  ),
  write(
    "workers.domains.attach",
    "PUT",
    `${A}/workers/domains`,
    "workers_scripts:write",
    { hostname: string, service: string, zone_id: string, "environment?": string },
    (call) => {
      const zone = call.account.zones.find((entry) => entry.id === call.body["zone_id"]);
      const hostname = text(call.body, "hostname") ?? "";
      const known = latest(call, "worker", "", text(call.body, "service") ?? "") !== undefined;
      if (!zone || !hostname.endsWith(`.${zone.name}`) || !known) {
        throw new ApiError(400, 990_601, "The domain, zone and service do not fit together.");
      }
      return change(() => {
        const old = latestAll(call, "worker_domain", "").find((d) => d["hostname"] === hostname);
        const id = text(old, "id") ?? call.newId("hex");
        const domain = { ...call.body, id, zone_name: zone.name, environment: "production" };
        call.store.put(at(call, "worker_domain", "", id), domain);
        return domain;
      });
    },
  ),
  write(
    "workers.domains.detach",
    "DELETE",
    `${A}/workers/domains/{domain}`,
    "workers_scripts:write",
    null,
    (call) => remove(call, "worker_domain", "", param(call, "domain")),
  ),
  write(
    "workers.routes.update",
    "PUT",
    `${Z}/workers/routes/{route}`,
    "workers_routes:write",
    { pattern: string, "script?": string },
    (call) => {
      const address = at(call, "worker_route", call.zone?.id ?? "", param(call, "route"));
      if (call.store.latest(address) === undefined) throw new ApiError(404, ...GONE);
      return change(() => {
        const route = { script: null, ...call.body, id: address.key };
        call.store.put(address, route);
        return route;
      });
    },
  ),
  write(
    "workers.routes.delete",
    "DELETE",
    `${Z}/workers/routes/{route}`,
    "workers_routes:write",
    null,
    (call) => remove(call, "worker_route", call.zone?.id ?? "", param(call, "route")),
  ),
  read(
    "durable_objects.namespaces.list",
    `${A}/workers/durable_objects/namespaces`,
    "workers_scripts:read",
    (call) => items(call, "durable_object"),
    pages(20, 1000),
  ),
  read(
    "workers.builds.list",
    `${A}/builds/workers/{tag}/builds`,
    "builds:read",
    (call) => {
      // Builds are found by the Worker's tag, which is not its name.
      const tag = param(call, "tag");
      const worker = documents(call, "worker", "").find((entry) => entry["tag"] === tag);
      if (worker === undefined) throw new ApiError(404, ...GONE);
      return worker["id"] === "gallery-api" ? items(call, "worker_build") : list([]);
    },
    pages(20, 200),
  ),
  read("workers.builds.get", `${A}/builds/builds/{build}`, "builds:read", (call) => {
    const build = need(call, "item", "worker_build", param(call, "build"), ...GONE).document;
    const from = build["build_trigger_metadata"];
    // One build shows more than the list: text that anybody with a commit can write.
    const commit = { ...(isObject(from) ? from : {}), commit_message: HOSTILE_TEXT };
    return value({ ...build, build_trigger_metadata: commit });
  }),
  read(
    "workers.builds.logs.list",
    `${A}/builds/builds/{build}/logs`,
    "builds:read",
    (call) => {
      need(call, "item", "worker_build", param(call, "build"), ...GONE);
      const said = [
        "Cloning repository",
        HOSTILE_TEXT,
        `${SECRET_MARK}-${call.account.alias}-build`,
      ];
      const lines = Array.from({ length: 240 }, (_, index) => [
        1_767_225_600_000 + index,
        said[index] ?? `step ${String(index)}`,
      ]);
      return list(lines);
    },
    {
      ...{ style: "cursor", items: "lines", size: null, next: "result.cursor" },
      ...{ fallback: 100, least: 1, most: 100 },
    },
  ),
  read(
    "workflows.list",
    `${A}/workflows`,
    "workers_scripts:read",
    (c) => items(c, "workflow"),
    pages(10, 100),
  ),
  read("vectorize.indexes.list", `${A}/vectorize/v2/indexes`, "vectorize:read", (call) =>
    items(call, "vectorize_index"),
  ),
  read(
    "ai.models.search",
    `${A}/ai/models/search`,
    "workers_ai:read",
    (call) => items(call, "ai_model"),
    pages(20, 100),
  ),
  read(
    "ai_gateway.gateways.list",
    `${A}/ai-gateway/gateways`,
    "ai_gateway:read",
    (call) => items(call, "ai_gateway"),
    { style: "page", items: null, fallback: 20, least: 1, most: 100, totals: false },
  ),
  read(
    "containers.applications.list",
    `${A}/containers/applications`,
    "containers:read",
    (call) => items(call, "container"),
    {
      ...{ style: "cursor", items: null, size: "per_page", next: "next_page_token" },
      ...{ fallback: 50, least: 1, most: 500 },
    },
  ),
  read(
    "billing.subscriptions.list",
    `${A}/subscriptions`,
    "billing:read",
    (call) => items(call, "subscription"),
    pages(20, 50),
  ),
  {
    // Only the filter is in the body, so this POST changes nothing.
    ...read("billing.usage.query", `${A}/billable/usage`, "billing:read", usage),
    method: "POST",
    body: {
      "Metric?": (json) => json === "usage" || json === "cost",
      ...{ "Granularity?": string, "TimePeriod?": object, "GroupBy?": array, "FilterBy?": object },
    },
  },
];

const DAY = 86_400_000;
/**
 * One record for each day and metric, or one for the whole period. A price is there only if
 * somebody asked for the cost.
 */
function usage(call: Call) {
  const { GroupBy, FilterBy, Granularity = "DAILY" } = call.body;
  if (Granularity !== "DAILY" && Granularity !== "PERIOD")
    throw new ApiError(400, 990_607, "The granularity is not known.");
  // The mock does not know what they would give. To ignore them would be a wrong answer.
  const keys = Array.isArray(GroupBy) ? GroupBy : [];
  const isZone = (key: unknown) =>
    isObject(key) && key["Type"] === "DIMENSION" && key["Key"] === "zone_id";
  if (FilterBy !== undefined || keys.length > 1 || !keys.every(isZone))
    throw new ApiError(400, 990_608, "No such filter or grouping in this mock.");
  const period = call.body["TimePeriod"];
  const time = (name: string) =>
    Date.parse((isObject(period) ? text(period, name) : null) ?? "") || null;
  const [from, to] = [time("From"), time("To")];
  if (period !== undefined && (from === null || to === null || from > to))
    throw new ApiError(400, 990_605, "The period is not valid.");
  if (from !== null && to !== null && to - from > 31 * DAY)
    throw new ApiError(400, 990_606, "The period is longer than 31 days.");
  const start = from ?? Date.parse("2026-01-01T00:00:00.000Z");
  const all = Math.max(1, Math.ceil(((to ?? start + DAY) - start) / DAY));
  const [days, length] = Granularity === "DAILY" ? [all, 1] : [1, all];
  const metrics = [
    { id: "workers_requests", unit: "requests", quantity: 120_000, cost: 0.03 },
    // Usage inside the free allowance costs nothing and is still listed.
    { id: "r2_storage", unit: "GB-month", quantity: 4, cost: 0 },
  ];
  const isCost = call.body["Metric"] === "cost";
  // Requests are shared among the zones. Storage belongs to none, and then the zone is null.
  const parts = (metric: string) => {
    const { zones } = call.account;
    if (keys.length === 0) return [{ share: 1, zone: {} }];
    if (metric !== "workers_requests") return [{ share: 1, zone: { x_ZoneId: null } }];
    return zones.map(({ id }) => ({ share: 1 / zones.length, zone: { x_ZoneId: id } }));
  };
  const records = Array.from({ length: days }, (_, day) =>
    metrics.flatMap(({ id, unit, quantity, cost }) =>
      parts(id).map(({ share, zone }) => ({
        ...{ ChargeCategory: "Usage", ChargeFrequency: "Usage-Based", ChargeDescription: id },
        ChargePeriodStart: new Date(start + day * DAY).toISOString(),
        ChargePeriodEnd: new Date(start + (day + 1) * length * DAY).toISOString(),
        ...{
          ConsumedQuantity: quantity * length * share,
          ConsumedUnit: unit,
          x_BillableMetricId: id,
        },
        ...(isCost ? { BilledCost: cost * length * share, BillingCurrency: "USD" } : {}),
        ...zone,
      })),
    ),
  );
  return value(records.flat());
}

/** One SELECT over the schema table. Anything else would be raw SQL, which is never allowed. */
function isSchemaQuery(sql: string): boolean {
  const words = /\b(?:alter|attach|create|delete|drop|insert|pragma|replace|update|vacuum)\b/iu;
  const from = [...sql.matchAll(/\b(?:from|join)\s+([a-z_]+)/giu)].map((match) => match[1] ?? "");
  const known = ["sqlite_schema", "pragma_table_info"];
  return (
    /^SELECT\b/u.test(sql) &&
    !/;|--|\/\*/u.test(sql) &&
    !words.test(sql) &&
    from.includes("sqlite_schema") &&
    from.every((table) => known.includes(table))
  );
}

const data: readonly Route[] = [
  {
    // A POST that only reads, but whose text decides what it does. The mock answers the one
    // shape a schema reader needs, and refuses text that could change or read rows.
    ...read("d1.query", `${A}/d1/database/{database}/query`, "d1:read", (call) => {
      const { document } = need(call, "d1_database", "", param(call, "database"), ...GONE);
      const column = (object: string, name: string, type: string, key: number) => ({
        ...{ object, kind: "table", parent: object, column_name: name },
        ...{ column_type: type, primary_key: key },
      });
      const tables = ["artists", "works", "editions", "sales"];
      const results = [
        column("artists", "id", "INTEGER", 1),
        column("artists", "name", "TEXT", 0),
        column("works", "id", "INTEGER", 1),
        column("works", "artist_id", "INTEGER", 0),
        // Each database has as many tables as it says, so that no two of them look the same.
        column("editions", "id", "INTEGER", 1),
        column("sales", "id", "INTEGER", 1),
      ].filter(({ object }) => tables.slice(0, Number(document["num_tables"])).includes(object));
      return value([
        {
          success: true,
          results,
          meta: { rows_read: results.length, rows_written: 0, changed_db: false },
        },
      ]);
    }),
    method: "POST",
    body: { sql: (json) => typeof json === "string" && isSchemaQuery(json) },
  },
  write(
    "d1.databases.update",
    "PATCH",
    `${A}/d1/database/{database}`,
    "d1:write",
    { read_replication: object },
    (call) => {
      const id = param(call, "database");
      const old = latest(call, "d1_database", "", id);
      if (old === undefined) throw new ApiError(404, ...GONE);
      const wanted = call.body["read_replication"];
      if (!isObject(wanted) || !["auto", "disabled"].includes(text(wanted, "mode") ?? "")) {
        throw new ApiError(400, 990_602, "The replication mode is not known.");
      }
      return change(() => {
        const next = { ...old, read_replication: wanted };
        call.store.put(at(call, "d1_database", "", id), next);
        return next;
      });
    },
  ),
  ...managedDomain(),
  read("kv.namespaces.get", `${A}/storage/kv/namespaces/{namespace}`, "kv:read", (call) =>
    value(need(call, "kv_namespace", "", param(call, "namespace"), ...GONE).document),
  ),
  write(
    "kv.namespaces.rename",
    "PUT",
    `${A}/storage/kv/namespaces/{namespace}`,
    "kv:write",
    { title: string },
    (call) => {
      const id = param(call, "namespace");
      const old = latest(call, "kv_namespace", "", id);
      if (old === undefined) throw new ApiError(404, ...GONE);
      return change(() => {
        const next = { ...old, title: call.body["title"] ?? "" };
        call.store.put(at(call, "kv_namespace", "", id), next);
        return next;
      });
    },
  ),
  write(
    "kv.namespaces.delete",
    "DELETE",
    `${A}/storage/kv/namespaces/{namespace}`,
    "kv:write",
    null,
    (call) => {
      const id = param(call, "namespace");
      if (latest(call, "kv_namespace", "", id) === undefined) throw new ApiError(404, ...GONE);
      return change(() => {
        call.store.put(at(call, "kv_namespace", "", id), null);
        return {};
      });
    },
  ),
  read("queues.metrics.get", `${A}/queues/{queue}/metrics`, "queues:read", (call) => {
    below(call, "queue", "queue");
    return value({ backlog_bytes: 2048, backlog_count: 12, oldest_message_timestamp_ms: null });
  }),
  write(
    "queues.update",
    "PATCH",
    `${A}/queues/{queue}`,
    "queues:write",
    { "queue_name?": string, "settings?": object },
    (call) => {
      const id = param(call, "queue");
      const old = latest(call, "queue", "", id);
      if (old === undefined) throw new ApiError(404, ...GONE);
      if (!isQueueSettings(call.body["settings"])) {
        throw new ApiError(400, 990_605, "The queue settings are not valid.");
      }
      return change(() => {
        const before = isObject(old["settings"]) ? old["settings"] : {};
        const wanted = isObject(call.body["settings"]) ? call.body["settings"] : {};
        const next = { ...old, ...call.body, settings: { ...before, ...wanted } };
        call.store.put(at(call, "queue", "", id), { ...next, modified_on: instant(call) });
        return next;
      });
    },
  ),
  write("queues.delete", "DELETE", `${A}/queues/{queue}`, "queues:write", null, (call) => {
    const id = param(call, "queue");
    if (latest(call, "queue", "", id) === undefined) throw new ApiError(404, ...GONE);
    return change(() => {
      call.store.put(at(call, "queue", "", id), null);
      return null;
    });
  }),
];

/** Public access and lifecycle of a bucket. Both have a default when nobody set them. */
function managedDomain(): Route[] {
  const bucket = `${A}/r2/buckets/{bucket}`;
  const make = (
    name: string,
    template: string,
    body: NonNullable<Route["body"]>,
    fallback: (call: Call) => JsonObject,
  ): Route[] => {
    const key = (call: Call) => at(call, "item", name, param(call, "bucket"));
    return [
      read(`r2.${name}.get`, template, "r2:read", (call) => {
        need(call, "r2_bucket", "", param(call, "bucket"), ...GONE);
        return value(call.store.read(key(call), call.age)?.document ?? fallback(call));
      }),
      write(`r2.${name}.update`, "PUT", template, "r2:write", body, (call) => {
        if (latest(call, "r2_bucket", "", param(call, "bucket")) === undefined) {
          throw new ApiError(404, ...GONE);
        }
        return change(() => {
          const next = { ...fallback(call), ...call.body };
          call.store.put(key(call), next);
          return next;
        });
      }),
    ];
  };
  return [
    read("r2.custom_domains.list", `${bucket}/domains/custom`, "r2:read", (call) => {
      const name = param(call, "bucket");
      need(call, "r2_bucket", "", name, ...GONE);
      const [zone] = call.account.zones;
      const domains =
        name !== "gallery-assets" || zone === undefined
          ? []
          : [
              {
                ...{ domain: `assets.${zone.name}`, enabled: true, minTLS: "1.2" },
                ...{ zoneId: zone.id, zoneName: zone.name },
                status: { ownership: "active", ssl: "active" },
              },
            ];
      return value({ domains });
    }),
    ...make("public_access", `${bucket}/domains/managed`, { enabled: boolean }, (call) => ({
      bucketId: `${call.account.idPrefix}-${param(call, "bucket")}`,
      domain: `pub-${param(call, "bucket")}.example.test`,
      enabled: false,
    })),
    ...make("lifecycle", `${bucket}/lifecycle`, { rules: array }, () => ({ rules: [] })),
  ];
}

/** Every request the mock can answer. */
export const ROUTES: readonly Route[] = [...CORE_ROUTES, ...security, ...compute, ...data];

export interface Match {
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
}

/** Find the route for a request. A path that needs decoding twice, or that climbs, never matches. */
export function matchRoute(method: string, path: string): Match | undefined {
  const parts = path.split("/");
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const wanted = route.template.split("/");
    if (wanted.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const matches = wanted.every((part, index) => {
      const given = parts[index] ?? "";
      if (!part.startsWith("{")) return part === given;
      const decoded = decode(given);
      if (decoded === undefined) return false;
      params[part.slice(1, -1)] = decoded;
      return true;
    });
    if (matches) return { route, params };
  }
  return undefined;
}

function decode(part: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(part);
  } catch {
    return undefined;
  }
  if (decoded === "" || decoded === "." || decoded === "..") return undefined;
  if (/[\p{Cc}/\\]/u.test(decoded)) return undefined;
  return WORD.test(decoded) ? decoded : undefined;
}
