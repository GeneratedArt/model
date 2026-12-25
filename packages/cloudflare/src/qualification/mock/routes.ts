import { type Json, type JsonObject, canonical, isObject, sha256, text } from "./json.ts";
import { type Account, EPOCH, HOSTILE_TEXT, SECRET_MARK, type Zone, bookmarkFor } from "./seed.ts";
import type { Address, Kind, Resource, Store } from "./store.ts";
import { isBucket, isSettingValue, isSplit, recordProblem } from "./values.ts";

/** An error the provider would return. The message is safe to show: it holds no request values. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: number;
  constructor(status: number, code: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** The part of a call that reads and changes state. */
export interface Call {
  readonly store: Store;
  readonly now: number;
  readonly account: Account;
  readonly zone: Zone | undefined;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: JsonObject;
  /** How far in the past reads look, in milliseconds. */
  readonly age: number;
  /** A new identifier that belongs to this account. */
  readonly newId: (form: "hex" | "uuid") => string;
}

export type Paging =
  | { readonly style: "none" }
  | {
      readonly style: "page";
      /** Where the items are inside `result`, or `null` when `result` is the array. */
      readonly items: string | null;
      readonly fallback: number;
      readonly least: number;
      readonly most: number;
      /** False when the documentation promises no totals, so only an empty page is the end. */
      readonly totals?: boolean;
    }
  | {
      readonly style: "cursor";
      readonly items: string | null;
      /** Null when the caller cannot choose a size. */
      readonly size: "limit" | "per_page" | "max_results" | null;
      /** Where the next cursor is. Absent means `result_info.cursor`. */
      readonly next?: "cursors.after" | "result.cursor" | "next_page_token";
      readonly fallback: number;
      readonly least: number;
      readonly most: number;
    };

export type Handled =
  | { readonly type: "value"; readonly value: Json }
  | { readonly type: "list"; readonly items: readonly Json[] }
  /** Nothing has changed yet. `commit` makes the change and returns the result. */
  | { readonly type: "change"; readonly commit: () => Json };

type Check = (value: Json | undefined) => boolean;

export interface Route {
  readonly operation: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly template: string;
  /** The permission group and level the documentation asks for, or `null` for token checks. */
  readonly permission: string | null;
  readonly mutation: boolean;
  readonly paging: Paging;
  readonly query: Readonly<Record<string, RegExp>>;
  /** Body properties. A name ending in `?` is optional. Others are refused. */
  readonly body: Readonly<Record<string, Check>> | null;
  readonly handle: (call: Call) => Handled;
}

export const WORD = /^\P{Cc}{1,255}$/u;
const FLAG = /^(?:true|false)$/u;
const COUNT = /^[1-9][0-9]{0,6}$/u;
export const NONE: Paging = { style: "none" };

export const string: Check = (value) => typeof value === "string" && value.length > 0;
export const boolean: Check = (value) => typeof value === "boolean";
const number: Check = (value) => typeof value === "number" && Number.isFinite(value);
export const object: Check = (value) => isObject(value);
export const array: Check = (value) => Array.isArray(value);
const present: Check = (value) => value !== undefined;

export function pages(
  fallback: number,
  most: number,
  items: string | null = null,
  least = 1,
): Paging {
  return { style: "page", items, fallback, least, most };
}

export function at(call: Call, kind: Kind, parent: string, key: string): Address {
  return { kind, account: call.account.alias, parent, key };
}

export function param(call: Call, name: string): string {
  const value = call.params[name];
  if (value === undefined) throw new Error(`the route has no ${name}`);
  return value;
}

export function need(
  call: Call,
  kind: Kind,
  parent: string,
  key: string,
  code: number,
  message: string,
): Resource {
  const found = call.store.read(at(call, kind, parent, key), call.age);
  if (found === undefined) throw new ApiError(404, code, message);
  return found;
}

export function documents(call: Call, kind: Kind, parent: string): JsonObject[] {
  return call.store
    .list(kind, call.account.alias, parent, call.age)
    .map((resource) => resource.document);
}

/** Writes are checked against the true state, as a real primary store would. */
export function latest(
  call: Call,
  kind: Kind,
  parent: string,
  key: string,
): JsonObject | undefined {
  return call.store.latest(at(call, kind, parent, key))?.document;
}

export function latestAll(call: Call, kind: Kind, parent: string): JsonObject[] {
  return call.store.listLatest(kind, call.account.alias, parent).map((entry) => entry.document);
}

export function instant(call: Call): string {
  return new Date(EPOCH + call.now).toISOString();
}

export const value = (json: Json): Handled => ({ type: "value", value: json });
export const list = (items: readonly Json[]): Handled => ({ type: "list", items });
export const change = (commit: () => Json): Handled => ({ type: "change", commit });

export function read(
  operation: string,
  template: string,
  permission: string | null,
  handle: Route["handle"],
  paging: Paging = NONE,
  query: Route["query"] = {},
): Route {
  return {
    operation,
    method: "GET",
    template,
    permission,
    mutation: false,
    paging,
    query,
    body: null,
    handle,
  };
}

export function write(
  operation: string,
  method: Route["method"],
  template: string,
  permission: string,
  body: Route["body"],
  handle: Route["handle"],
  query: Route["query"] = {},
): Route {
  return {
    operation,
    method,
    template,
    permission,
    mutation: true,
    paging: NONE,
    query,
    body,
    handle,
  };
}

// --- Workers ---------------------------------------------------------------------------------

const NO_WORKER = [10007, "This Worker does not exist on your account."] as const;

function versions(call: Call, worker: string): JsonObject[] {
  return latestAll(call, "worker_version", worker);
}

function byNumber(a: JsonObject, b: JsonObject): number {
  return Number(b["number"]) - Number(a["number"]);
}

function activeVersion(call: Call, worker: string): JsonObject | undefined {
  const deployment = latestAll(call, "worker_deployment", worker).at(-1);
  const entries = deployment?.["versions"];
  const id = Array.isArray(entries) ? text(entries[0], "version_id") : undefined;
  return id === undefined ? undefined : latest(call, "worker_version", worker, id);
}

function bindingsOf(version: JsonObject | undefined): JsonObject[] {
  const resources = version?.["resources"];
  const found = isObject(resources) ? resources["bindings"] : undefined;
  return Array.isArray(found) ? found.filter(isObject) : [];
}

function migrationOf(version: JsonObject | undefined): string | undefined {
  const resources = version?.["resources"];
  return isObject(resources) ? text(resources["script_runtime"], "migration_tag") : undefined;
}

const NO_VALUE = new Set(["secret_text", "secret_key"]);

/**
 * The bindings that an upload ends up with. What it does not name is gone, unless `keep_bindings`
 * keeps that type. `inherit` takes the one of the same name from the latest upload.
 */
function bindingsFrom(call: Call, worker: string, metadata: JsonObject): JsonObject[] {
  // The provider takes the version that was uploaded last, also if another one serves.
  const now = bindingsOf(versions(call, worker).sort(byNumber)[0]);
  const wanted = Array.isArray(metadata["bindings"]) ? metadata["bindings"].filter(isObject) : [];
  const kept = Array.isArray(metadata["keep_bindings"]) ? metadata["keep_bindings"] : [];
  const found = wanted.flatMap((binding) => {
    if (binding["type"] !== "inherit") return [binding];
    const old = now.find(({ name }) => name === (binding["old_name"] ?? binding["name"]));
    if (old !== undefined) return [{ ...old, name: binding["name"] ?? null }];
    if (call.query["bindings_inherit"] !== "strict") return [];
    throw new ApiError(400, 10057, "A binding to inherit does not exist.");
  });
  const names = new Set(found.map(({ name }) => name));
  const rest = now.filter(({ type, name }) => kept.includes(type ?? null) && !names.has(name));
  return [...found, ...rest].map((binding) =>
    // A value that is secret is dropped here, so that no fixture or report can hold it.
    NO_VALUE.has(text(binding, "type") ?? "")
      ? { type: binding["type"] ?? null, name: binding["name"] ?? null }
      : binding,
  );
}

/** Every change of settings or secrets makes a version and serves it at once. */
export function replaceBindings(call: Call, worker: string, bindings: Json, rest: JsonObject = {}) {
  const version = addVersion(call, worker, { ...rest, bindings }, { settings: rest });
  addDeployment(call, worker, [{ version_id: version["id"] ?? "", percentage: 100 }], {});
}
export const activeBindings = (call: Call, worker: string): JsonObject[] =>
  bindingsOf(activeVersion(call, worker));

function addVersion(call: Call, worker: string, metadata: JsonObject, modules: Json): JsonObject {
  const id = call.newId("uuid");
  const newest = versions(call, worker).sort(byNumber)[0];
  const tag = migrationOf(activeVersion(call, worker));
  const version: JsonObject = {
    id,
    number: Number(newest?.["number"] ?? 0) + 1,
    metadata: { created_on: instant(call), source: "api" },
    resources: {
      bindings: bindingsFrom(call, worker, metadata),
      script: { etag: sha256(canonical(modules)).slice(7), handlers: ["fetch"] },
      script_runtime: {
        compatibility_date: text(metadata, "compatibility_date") ?? "2025-12-01",
        ...(tag === undefined ? {} : { migration_tag: tag }),
      },
    },
    ...(isObject(metadata["annotations"]) ? { annotations: metadata["annotations"] } : {}),
  };
  call.store.put(at(call, "worker_version", worker, id), version);
  return version;
}

function addDeployment(call: Call, worker: string, split: Json, annotations: Json): JsonObject {
  const id = call.newId("uuid");
  const deployment: JsonObject = {
    id,
    source: "api",
    strategy: "percentage",
    created_on: instant(call),
    versions: split,
    annotations,
  };
  call.store.put(at(call, "worker_deployment", worker, id), deployment);
  return deployment;
}

const MISSING_BINDING: readonly (readonly [string, Kind, string])[] = [
  ["r2_bucket", "r2_bucket", "bucket_name"],
  ["kv_namespace", "kv_namespace", "namespace_id"],
];

/** The two documented reasons for refusing a deployment of an older version. */
function checkDeployable(call: Call, worker: string, version: JsonObject): void {
  for (const binding of bindingsOf(version)) {
    for (const [type, kind, field] of MISSING_BINDING) {
      if (binding["type"] !== type) continue;
      const key = text(binding, field);
      if (key === undefined || latest(call, kind, "", key) === undefined) {
        throw new ApiError(400, 990_101, "The version is bound to a resource that is gone.");
      }
    }
    if (binding["type"] === "queue") {
      const name = text(binding, "queue_name");
      if (!latestAll(call, "queue", "").some((queue) => queue["queue_name"] === name)) {
        throw new ApiError(400, 990_101, "The version is bound to a resource that is gone.");
      }
    }
  }
  const active = activeVersion(call, worker);
  if (active !== undefined && migrationOf(active) !== migrationOf(version)) {
    throw new ApiError(400, 990_102, "A Durable Object change lies between these versions.");
  }
}

function settingsOf(call: Call): JsonObject {
  const name = param(call, "script");
  const worker = need(call, "worker", "", name, ...NO_WORKER).document;
  return {
    bindings: bindingsOf(activeVersion(call, name)),
    compatibility_date: worker["compatibility_date"] ?? null,
    compatibility_flags: worker["compatibility_flags"] ?? [],
    usage_model: worker["usage_model"] ?? null,
    logpush: worker["logpush"] ?? false,
    observability: worker["observability"] ?? null,
  };
}

const SCRIPTS = "/accounts/{account_id}/workers/scripts";
const SCRIPT = `${SCRIPTS}/{script}`;

const workers: readonly Route[] = [
  read("workers.scripts.list", SCRIPTS, "workers_scripts:read", (call) =>
    list(documents(call, "worker", "")),
  ),
  read("workers.settings.get", `${SCRIPT}/settings`, "workers_scripts:read", (call) =>
    value(settingsOf(call)),
  ),
  read(
    "workers.versions.list",
    `${SCRIPT}/versions`,
    "workers_scripts:read",
    (call) => {
      const name = param(call, "script");
      need(call, "worker", "", name, ...NO_WORKER);
      const found = documents(call, "worker_version", name).sort(byNumber);
      const brief = found.map((version) => ({
        id: version["id"] ?? null,
        number: version["number"] ?? null,
        metadata: version["metadata"] ?? {},
      }));
      // With this filter the provider ignores the page and answers with all of them.
      return call.query["deployable"] === "true"
        ? value({ items: brief.slice(0, 100) })
        : list(brief);
    },
    { style: "page", items: "items", fallback: 10, least: 1, most: 100, totals: false },
    { deployable: FLAG },
  ),
  read("workers.versions.get", `${SCRIPT}/versions/{version}`, "workers_scripts:read", (call) =>
    value(
      need(
        call,
        "worker_version",
        param(call, "script"),
        param(call, "version"),
        990_103,
        "The version does not exist.",
      ).document,
    ),
  ),
  read(
    "workers.deployments.list",
    `${SCRIPT}/deployments`,
    "workers_scripts:read",
    (call) => {
      const name = param(call, "script");
      need(call, "worker", "", name, ...NO_WORKER);
      // The newest comes first. The first entry is the one serving traffic.
      return list(documents(call, "worker_deployment", name).reverse());
    },
    pages(10, 100, "deployments"),
  ),
  read(
    "workers.deployments.get",
    `${SCRIPT}/deployments/{deployment}`,
    "workers_scripts:read",
    (call) =>
      value(
        need(
          call,
          "worker_deployment",
          param(call, "script"),
          param(call, "deployment"),
          990_104,
          "The deployment does not exist.",
        ).document,
      ),
  ),
  read("workers.secrets.list", `${SCRIPT}/secrets`, "workers_scripts:read", (call) => {
    const name = param(call, "script");
    need(call, "worker", "", name, ...NO_WORKER);
    // The names come from the version that serves now, so an upload without them loses them.
    return list(
      bindingsOf(activeVersion(call, name)).filter(
        ({ type }) => typeof type === "string" && NO_VALUE.has(type),
      ),
    );
  }),
  read(
    "workers.domains.list",
    "/accounts/{account_id}/workers/domains",
    "workers_scripts:read",
    (call) => list(documents(call, "worker_domain", "")),
  ),
  read("workers.routes.list", "/zones/{zone_id}/workers/routes", "workers_routes:read", (call) =>
    list(documents(call, "worker_route", call.zone?.id ?? "")),
  ),
  {
    // A POST that only reads. A policy that treats every POST as a write would block it.
    ...read(
      "workers.telemetry.query",
      "/accounts/{account_id}/workers/observability/telemetry/query",
      "observability:read",
      (call) => {
        const prefix = `${call.account.idPrefix}0000-log`;
        const messages = [
          "request finished",
          HOSTILE_TEXT,
          `${SECRET_MARK}-${call.account.alias}-log`,
        ];
        const events = messages.map((message, index) => ({
          $metadata: {
            id: `${prefix}-${String(index)}`,
            service: "gallery-api",
            level: index === 0 ? "info" : "error",
            message,
          },
          timestamp: EPOCH - 60_000 * (index + 1),
          dataset: "cloudflare-workers",
        }));
        const limit = typeof call.body["limit"] === "number" ? call.body["limit"] : 50;
        return value({
          events: { count: events.length, events: events.slice(0, limit) },
          statistics: { bytes_read: 4096, elapsed: 0.01, rows_read: events.length },
        });
      },
    ),
    method: "POST",
    body: {
      queryId: string,
      timeframe: (json) => isObject(json) && number(json["from"]) && number(json["to"]),
      "limit?": number,
      "view?": string,
      "parameters?": object,
      "dry?": boolean,
    },
  },
  write(
    "workers.scripts.put",
    "PUT",
    SCRIPT,
    "workers_scripts:write",
    { metadata: object, modules: object },
    (call) => {
      const name = param(call, "script");
      const metadata = isObject(call.body["metadata"]) ? call.body["metadata"] : {};
      checkModules(call.body);
      return change(() => {
        const old = latest(call, "worker", "", name);
        const version = addVersion(call, name, metadata, call.body["modules"] ?? {});
        addDeployment(call, name, [{ version_id: version["id"] ?? "", percentage: 100 }], {});
        const worker: JsonObject = {
          id: name,
          tag: old?.["tag"] ?? call.newId("hex"),
          etag: sha256(canonical(call.body["modules"] ?? {})).slice(7),
          handlers: ["fetch"],
          compatibility_date: text(metadata, "compatibility_date") ?? "2025-12-01",
          compatibility_flags: [],
          usage_model: "standard",
          created_on: old?.["created_on"] ?? instant(call),
          modified_on: instant(call),
          logpush: false,
          observability: metadata["observability"] ?? { enabled: false },
        };
        call.store.put(at(call, "worker", "", name), worker);
        return worker;
      });
    },
  ),
  write(
    "workers.versions.create",
    "POST",
    `${SCRIPT}/versions`,
    "workers_scripts:write",
    { metadata: object, modules: object },
    (call) => {
      const name = param(call, "script");
      if (latest(call, "worker", "", name) === undefined) throw new ApiError(404, ...NO_WORKER);
      const metadata = isObject(call.body["metadata"]) ? call.body["metadata"] : {};
      checkModules(call.body);
      if (metadata["migrations"] !== undefined) {
        throw new ApiError(400, 10211, "Durable Object changes need a full deployment.");
      }
      return change(() => addVersion(call, name, metadata, call.body["modules"] ?? {}));
    },
    { bindings_inherit: WORD },
  ),
  write(
    "workers.deployments.create",
    "POST",
    `${SCRIPT}/deployments`,
    "workers_scripts:write",
    { strategy: (json) => json === "percentage", versions: array, "annotations?": object },
    (call) => {
      const name = param(call, "script");
      if (latest(call, "worker", "", name) === undefined) throw new ApiError(404, ...NO_WORKER);
      const split = Array.isArray(call.body["versions"]) ? call.body["versions"] : [];
      if (!isSplit(split)) {
        throw new ApiError(400, 990_105, "Give one or two versions that add up to 100 percent.");
      }
      const recent = versions(call, name).sort(byNumber).slice(0, 100);
      for (const entry of split) {
        const id = text(entry, "version_id");
        const version = recent.find((candidate) => candidate["id"] === id);
        if (version === undefined) {
          throw new ApiError(400, 990_103, "The version does not exist.");
        }
        checkDeployable(call, name, version);
      }
      return change(() => addDeployment(call, name, split, call.body["annotations"] ?? {}));
    },
    { force: FLAG },
  ),
  write(
    "workers.settings.patch",
    "PATCH",
    `${SCRIPT}/settings`,
    "workers_scripts:write",
    { settings: object },
    (call) => {
      const name = param(call, "script");
      const worker = latest(call, "worker", "", name);
      if (worker === undefined) throw new ApiError(404, ...NO_WORKER);
      const wanted = isObject(call.body["settings"]) ? call.body["settings"] : {};
      const allowed = ["bindings", "compatibility_date", "logpush", "observability"];
      if (Object.keys(wanted).some((key) => !allowed.includes(key))) {
        throw new ApiError(400, 990_106, "The setting is not supported.");
      }
      return change(() => {
        const { bindings, ...rest } = wanted;
        call.store.put(at(call, "worker", "", name), {
          ...worker,
          ...rest,
          modified_on: instant(call),
        });
        replaceBindings(call, name, bindings ?? activeBindings(call, name), rest);
        return settingsOf({ ...call, age: 0 });
      });
    },
  ),
  write(
    "workers.scripts.delete",
    "DELETE",
    SCRIPT,
    "workers_scripts:write",
    null,
    (call) => {
      const name = param(call, "script");
      if (latest(call, "worker", "", name) === undefined) throw new ApiError(404, ...NO_WORKER);
      const consumers = latestAll(call, "queue", "").flatMap((queue) => {
        const parent = text(queue, "queue_id") ?? "";
        return call.store
          .listLatest("queue_consumer", call.account.alias, parent)
          .filter(({ document }) => document["script_name"] === name)
          .map(({ key }) => at(call, "queue_consumer", parent, key));
      });
      const objects = call.store
        .listLatest("item", call.account.alias, "durable_object")
        .filter(({ document }) => document["script"] === name)
        .map(({ key }) => at(call, "item", "durable_object", key));
      // `force` is about other Workers that lead here. What belongs to this one just goes.
      const isUsed = latestAll(call, "worker", "").some(({ id }) => {
        if (typeof id !== "string" || id === name) return false;
        return bindingsOf(activeVersion(call, id)).some(
          (binding) => binding["service"] === name || binding["script_name"] === name,
        );
      });
      if (isUsed && call.query["force"] !== "true") {
        throw new ApiError(400, 990_107, "Another Worker still refers to this one.");
      }
      return change(() => {
        const parts = (["worker_version", "worker_deployment"] as const).flatMap((kind) =>
          call.store
            .listLatest(kind, call.account.alias, name)
            .map(({ key }) => at(call, kind, name, key)),
        );
        const all = [at(call, "worker", "", name), ...parts, ...consumers, ...objects];
        for (const address of all) call.store.put(address, null);
        return null;
      });
    },
    { force: FLAG },
  ),
  write(
    "workers.routes.create",
    "POST",
    "/zones/{zone_id}/workers/routes",
    "workers_routes:write",
    { pattern: string, "script?": string },
    (call) => {
      const zone = call.zone?.id ?? "";
      const taken = latestAll(call, "worker_route", zone).some(
        (route) => route["pattern"] === call.body["pattern"],
      );
      if (taken) throw new ApiError(409, 10020, "A route with the same pattern already exists.");
      return change(() => {
        const id = call.newId("hex");
        const route = {
          id,
          pattern: call.body["pattern"] ?? "",
          script: call.body["script"] ?? null,
        };
        call.store.put(at(call, "worker_route", zone, id), route);
        return route;
      });
    },
  ),
];

function checkModules(body: JsonObject): void {
  const main = text(body["metadata"], "main_module");
  const modules = body["modules"];
  if (main === undefined || !isObject(modules) || typeof modules[main] !== "string") {
    throw new ApiError(400, 10021, "The main module is missing from the upload.");
  }
}

// --- Zones and DNS ---------------------------------------------------------------------------

const DNS = "/zones/{zone_id}/dns_records";
const DNS_TYPES = ["A", "AAAA", "CAA", "CNAME", "MX", "NS", "SRV", "TXT"];
const NO_RECORD = [81044, "Record does not exist."] as const;
const DNS_FIELDS: Readonly<Record<string, Check>> = {
  "content?": string,
  "priority?": number,
  "name?": string,
  "proxied?": boolean,
  "ttl?": (json) => number(json) && (json === 1 || (Number(json) >= 60 && Number(json) <= 86_400)),
  "comment?": (json) => typeof json === "string" || json === null,
  "type?": (json) => typeof json === "string" && DNS_TYPES.includes(json),
};

const RECORD_ERRORS = {
  outside: [990_201, "The record name is outside the zone."],
  content: [9005, "The content does not fit the type of the record."],
  identical: [81058, "An identical record already exists."],
  conflict: [81053, "A record that excludes this one already exists."],
} as const;

function checkRecord(call: Call, record: JsonObject, id: string | null): void {
  const zone = call.zone;
  const others = latestAll(call, "dns_record", zone?.id ?? "").filter((one) => one["id"] !== id);
  const problem = recordProblem(record, others, zone?.name ?? "");
  if (problem === null) return;
  const [code, message] = RECORD_ERRORS[problem];
  throw new ApiError(400, code, message);
}

const zones: readonly Route[] = [
  read(
    "zones.list",
    "/zones",
    "zone:read",
    (call) => {
      const name = call.query["name"];
      const status = call.query["status"];
      return list(
        documents(call, "zone", "").filter(
          (zone) =>
            (name === undefined || zone["name"] === name) &&
            (status === undefined || zone["status"] === status),
        ),
      );
    },
    pages(20, 50, null, 5),
    {
      name: WORD,
      status: /^(?:active|initializing|moved|pending)$/u,
      "account.id": /^[0-9a-f]{32}$/u,
    },
  ),
  read("zones.get", "/zones/{zone_id}", "zone:read", (call) =>
    value(need(call, "zone", "", call.zone?.id ?? "", 1001, "Invalid zone identifier").document),
  ),
  read("zones.settings.get", "/zones/{zone_id}/settings/{setting}", "zone_settings:read", (call) =>
    value(
      need(
        call,
        "zone_setting",
        call.zone?.id ?? "",
        param(call, "setting"),
        1006,
        "Unrecognized zone setting name",
      ).document,
    ),
  ),
  write(
    "zones.settings.patch",
    "PATCH",
    "/zones/{zone_id}/settings/{setting}",
    "zone_settings:write",
    { value: present },
    (call) => {
      const zone = call.zone?.id ?? "";
      const id = param(call, "setting");
      const old = latest(call, "zone_setting", zone, id);
      if (old === undefined) throw new ApiError(404, 1006, "Unrecognized zone setting name");
      if (!isSettingValue(id, call.body["value"] ?? null)) {
        throw new ApiError(400, 1007, "Invalid value for zone setting");
      }
      return change(() => {
        const next = { ...old, value: call.body["value"] ?? null, modified_on: instant(call) };
        call.store.put(at(call, "zone_setting", zone, id), next);
        return next;
      });
    },
  ),
  read(
    "dns.records.list",
    DNS,
    "dns:read",
    (call) => {
      const { query } = call;
      const exact = query["name.exact"] ?? query["name"];
      const part = query["name.contains"];
      return list(
        documents(call, "dns_record", call.zone?.id ?? "").filter((record) => {
          const name = text(record, "name") ?? "";
          return (
            (query["type"] === undefined || record["type"] === query["type"]) &&
            (exact === undefined || name === exact) &&
            (part === undefined || name.includes(part))
          );
        }),
      );
    },
    pages(100, 5_000_000),
    { type: /^[A-Z]{1,6}$/u, name: WORD, "name.exact": WORD, "name.contains": WORD },
  ),
  read("dns.records.get", `${DNS}/{record}`, "dns:read", (call) =>
    value(
      need(call, "dns_record", call.zone?.id ?? "", param(call, "record"), ...NO_RECORD).document,
    ),
  ),
  write(
    "dns.records.create",
    "POST",
    DNS,
    "dns:write",
    { ...DNS_FIELDS, type: DNS_FIELDS["type?"] ?? string, name: string, content: string },
    (call) => {
      checkRecord(call, call.body, null);
      return change(() => {
        const id = call.newId("hex");
        const record: JsonObject = {
          proxied: false,
          proxiable: true,
          ttl: 1,
          comment: null,
          ...call.body,
          id,
          created_on: instant(call),
          modified_on: instant(call),
        };
        call.store.put(at(call, "dns_record", call.zone?.id ?? "", id), record);
        return record;
      });
    },
  ),
  write("dns.records.patch", "PATCH", `${DNS}/{record}`, "dns:write", DNS_FIELDS, (call) => {
    const zone = call.zone?.id ?? "";
    const id = param(call, "record");
    const old = latest(call, "dns_record", zone, id);
    if (old === undefined) throw new ApiError(404, ...NO_RECORD);
    checkRecord(call, { ...old, ...call.body }, id);
    return change(() => {
      const next = { ...old, ...call.body, modified_on: instant(call) };
      call.store.put(at(call, "dns_record", zone, id), next);
      return next;
    });
  }),
  write("dns.records.delete", "DELETE", `${DNS}/{record}`, "dns:write", null, (call) => {
    const zone = call.zone?.id ?? "";
    const id = param(call, "record");
    if (latest(call, "dns_record", zone, id) === undefined) throw new ApiError(404, ...NO_RECORD);
    return change(() => {
      call.store.put(at(call, "dns_record", zone, id), null);
      return { id };
    });
  }),
];

// --- Storage ---------------------------------------------------------------------------------

const D1 = "/accounts/{account_id}/d1/database";
const NO_DATABASE = [7404, "The database could not be found."] as const;
const RETENTION = 30 * 24 * 3_600_000;

const storage: readonly Route[] = [
  read(
    "d1.databases.list",
    D1,
    "d1:read",
    (call) => {
      const name = call.query["name"];
      return list(
        documents(call, "d1_database", "").filter(
          (entry) => name === undefined || (text(entry, "name") ?? "").includes(name),
        ),
      );
    },
    pages(100, 10_000, null, 10),
    { name: WORD },
  ),
  read("d1.databases.get", `${D1}/{database}`, "d1:read", (call) =>
    value(need(call, "d1_database", "", param(call, "database"), ...NO_DATABASE).document),
  ),
  read(
    "d1.bookmark.get",
    `${D1}/{database}/time_travel/bookmark`,
    "d1:read",
    (call) => {
      const id = param(call, "database");
      need(call, "d1_database", "", id, ...NO_DATABASE);
      const limit = call.query["timestamp"];
      const marks = documents(call, "d1_bookmark", id).filter(
        (mark) => limit === undefined || Date.parse(text(mark, "at") ?? "") <= Date.parse(limit),
      );
      const found = marks.at(-1);
      if (found === undefined) {
        throw new ApiError(400, 990_301, "No bookmark is available at that time.");
      }
      return value({ bookmark: found["bookmark"] ?? null });
    },
    NONE,
    { timestamp: /^\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})$/u },
  ),
  write(
    "d1.databases.create",
    "POST",
    D1,
    "d1:write",
    { name: string, "primary_location_hint?": string, "jurisdiction?": string },
    (call) => {
      if (latestAll(call, "d1_database", "").some((entry) => entry["name"] === call.body["name"])) {
        throw new ApiError(400, 7502, "A database with that name already exists.");
      }
      return change(() => {
        const id = call.newId("uuid");
        const database: JsonObject = {
          uuid: id,
          name: call.body["name"] ?? "",
          version: "production",
          num_tables: 0,
          file_size: 12_288,
          created_at: instant(call),
          read_replication: { mode: "disabled" },
        };
        call.store.put(at(call, "d1_database", "", id), database);
        const bookmark = bookmarkFor(id, 0);
        call.store.put(at(call, "d1_bookmark", id, bookmark), { bookmark, at: instant(call) });
        return database;
      });
    },
  ),
  write(
    "d1.databases.restore",
    "POST",
    `${D1}/{database}/time_travel/restore`,
    "d1:write",
    null,
    (call) => {
      const id = param(call, "database");
      if (latest(call, "d1_database", "", id) === undefined) {
        throw new ApiError(404, ...NO_DATABASE);
      }
      const marks = latestAll(call, "d1_bookmark", id);
      const target = marks.find((mark) => mark["bookmark"] === call.query["bookmark"]);
      const taken = Date.parse(text(target, "at") ?? "");
      if (target === undefined || EPOCH + call.now - taken > RETENTION) {
        throw new ApiError(400, 990_302, "The bookmark is unknown or too old to restore.");
      }
      return change(() => {
        const bookmark = bookmarkFor(id, marks.length);
        const previous = marks.at(-1)?.["bookmark"] ?? null;
        call.store.put(at(call, "d1_bookmark", id, bookmark), {
          bookmark,
          at: instant(call),
          restored_from: target["bookmark"] ?? null,
        });
        return { bookmark, previous_bookmark: previous, message: "The database was restored." };
      });
    },
    { bookmark: /^[0-9a-f-]{20,80}$/u },
  ),
  write("d1.databases.delete", "DELETE", `${D1}/{database}`, "d1:write", null, (call) => {
    const id = param(call, "database");
    if (latest(call, "d1_database", "", id) === undefined) throw new ApiError(404, ...NO_DATABASE);
    return change(() => {
      call.store.put(at(call, "d1_database", "", id), null);
      return null;
    });
  }),
  read(
    "r2.buckets.list",
    "/accounts/{account_id}/r2/buckets",
    "r2:read",
    (call) => {
      const part = call.query["name_contains"];
      return list(
        documents(call, "r2_bucket", "").filter(
          (bucket) => part === undefined || (text(bucket, "name") ?? "").includes(part),
        ),
      );
    },
    { style: "cursor", items: "buckets", size: "per_page", fallback: 20, least: 1, most: 1000 },
    { name_contains: WORD },
  ),
  read("r2.buckets.get", "/accounts/{account_id}/r2/buckets/{bucket}", "r2:read", (call) =>
    value(
      need(
        call,
        "r2_bucket",
        "",
        param(call, "bucket"),
        10006,
        "The specified bucket does not exist.",
      ).document,
    ),
  ),
  write(
    "r2.buckets.create",
    "POST",
    "/accounts/{account_id}/r2/buckets",
    "r2:write",
    { name: string, "locationHint?": string, "storageClass?": string },
    (call) => {
      const name = text(call.body, "name") ?? "";
      if (!isBucket(call.body)) throw new ApiError(400, 10005, "The bucket is not valid.");
      if (latest(call, "r2_bucket", "", name) !== undefined) {
        throw new ApiError(409, 10004, "The bucket you tried to create already exists.");
      }
      return change(() => {
        const bucket: JsonObject = {
          name,
          creation_date: instant(call),
          location: call.body["locationHint"] ?? "WEUR",
          storage_class: call.body["storageClass"] ?? "Standard",
          jurisdiction: "default",
        };
        call.store.put(at(call, "r2_bucket", "", name), bucket);
        return bucket;
      });
    },
  ),
  write(
    "r2.buckets.delete",
    "DELETE",
    "/accounts/{account_id}/r2/buckets/{bucket}",
    "r2:write",
    null,
    (call) => {
      const name = param(call, "bucket");
      if (latest(call, "r2_bucket", "", name) === undefined) {
        throw new ApiError(404, 10006, "The specified bucket does not exist.");
      }
      if (latestAll(call, "r2_object", name).length > 0) {
        throw new ApiError(409, 10008, "The bucket you tried to delete is not empty.");
      }
      return change(() => {
        call.store.put(at(call, "r2_bucket", "", name), null);
        return {};
      });
    },
  ),
  read(
    "kv.namespaces.list",
    "/accounts/{account_id}/storage/kv/namespaces",
    "kv:read",
    (call) => list(documents(call, "kv_namespace", "")),
    pages(20, 1000),
  ),
  read(
    "kv.keys.list",
    "/accounts/{account_id}/storage/kv/namespaces/{namespace}/keys",
    "kv:read",
    (call) => {
      const id = param(call, "namespace");
      need(call, "kv_namespace", "", id, 10013, "The namespace was not found.");
      const prefix = call.query["prefix"] ?? "";
      return list(
        documents(call, "kv_key", id).filter((key) => (text(key, "name") ?? "").startsWith(prefix)),
      );
    },
    { style: "cursor", items: null, size: "limit", fallback: 1000, least: 10, most: 1000 },
    { prefix: WORD },
  ),
  write(
    "kv.namespaces.create",
    "POST",
    "/accounts/{account_id}/storage/kv/namespaces",
    "kv:write",
    { title: string },
    (call) => {
      if (
        latestAll(call, "kv_namespace", "").some((entry) => entry["title"] === call.body["title"])
      ) {
        throw new ApiError(400, 10014, "A namespace with this title already exists.");
      }
      return change(() => {
        const id = call.newId("hex");
        const namespace = { id, title: call.body["title"] ?? "", supports_url_encoding: true };
        call.store.put(at(call, "kv_namespace", "", id), namespace);
        return namespace;
      });
    },
  ),
];

// --- Queues and Pages ------------------------------------------------------------------------

const QUEUES = "/accounts/{account_id}/queues";
const CONSUMERS = `${QUEUES}/{queue}/consumers`;
const PROJECTS = "/accounts/{account_id}/pages/projects";
const NO_QUEUE = [11000, "The queue does not exist."] as const;
const NO_PROJECT = [8000007, "Project not found."] as const;
const CONSUMER: Readonly<Record<string, Check>> = {
  type: (json) => json === "worker",
  script_name: string,
  "dead_letter_queue?": string,
  "settings?": object,
};

function consumerOf(call: Call, id: string): JsonObject {
  return {
    consumer_id: id,
    type: "worker",
    script_name: call.body["script_name"] ?? "",
    dead_letter_queue: call.body["dead_letter_queue"] ?? null,
    settings: call.body["settings"] ?? {},
    created_on: instant(call),
  };
}

function checkConsumer(call: Call): void {
  if (latest(call, "worker", "", text(call.body, "script_name") ?? "") === undefined) {
    throw new ApiError(400, 990_401, "The consumer names a Worker that does not exist.");
  }
}

const delivery: readonly Route[] = [
  read(
    "queues.list",
    QUEUES,
    "queues:read",
    (call) => list(documents(call, "queue", "")),
    pages(20, 100),
  ),
  read("queues.get", `${QUEUES}/{queue}`, "queues:read", (call) =>
    value(need(call, "queue", "", param(call, "queue"), ...NO_QUEUE).document),
  ),
  read("queues.consumers.list", CONSUMERS, "queues:read", (call) => {
    const queue = param(call, "queue");
    need(call, "queue", "", queue, ...NO_QUEUE);
    return list(documents(call, "queue_consumer", queue));
  }),
  write("queues.create", "POST", QUEUES, "queues:write", { queue_name: string }, (call) => {
    const name = call.body["queue_name"];
    if (latestAll(call, "queue", "").some((queue) => queue["queue_name"] === name)) {
      throw new ApiError(409, 11009, "A queue with this name already exists.");
    }
    return change(() => {
      const id = call.newId("hex");
      const queue: JsonObject = {
        queue_id: id,
        queue_name: name ?? "",
        created_on: instant(call),
        modified_on: instant(call),
        producers_total_count: 0,
        consumers_total_count: 0,
        settings: { delivery_delay: 0, delivery_paused: false, message_retention_period: 345_600 },
      };
      call.store.put(at(call, "queue", "", id), queue);
      return queue;
    });
  }),
  write("queues.consumers.create", "POST", CONSUMERS, "queues:write", CONSUMER, (call) => {
    const queue = param(call, "queue");
    if (latest(call, "queue", "", queue) === undefined) throw new ApiError(404, ...NO_QUEUE);
    checkConsumer(call);
    if (latestAll(call, "queue_consumer", queue).length > 0) {
      throw new ApiError(400, 11004, "The queue already has a consumer.");
    }
    return change(() => {
      const id = call.newId("hex");
      const consumer = consumerOf(call, id);
      call.store.put(at(call, "queue_consumer", queue, id), consumer);
      return consumer;
    });
  }),
  write(
    "queues.consumers.update",
    "PUT",
    `${CONSUMERS}/{consumer}`,
    "queues:write",
    CONSUMER,
    (call) => {
      const queue = param(call, "queue");
      const id = param(call, "consumer");
      if (latest(call, "queue_consumer", queue, id) === undefined) {
        throw new ApiError(404, 990_402, "The consumer does not exist.");
      }
      checkConsumer(call);
      return change(() => {
        const consumer = consumerOf(call, id);
        call.store.put(at(call, "queue_consumer", queue, id), consumer);
        return consumer;
      });
    },
  ),
  write(
    "queues.consumers.delete",
    "DELETE",
    `${CONSUMERS}/{consumer}`,
    "queues:write",
    null,
    (call) => {
      const address = at(call, "queue_consumer", param(call, "queue"), param(call, "consumer"));
      if (call.store.latest(address) === undefined) {
        throw new ApiError(404, 990_402, "The consumer does not exist.");
      }
      return change(() => {
        call.store.put(address, null);
        return null;
      });
    },
  ),
  read(
    "pages.projects.list",
    PROJECTS,
    "pages:read",
    (call) => list(documents(call, "pages_project", "")),
    pages(10, 10),
  ),
  read("pages.projects.get", `${PROJECTS}/{project}`, "pages:read", (call) =>
    value(need(call, "pages_project", "", param(call, "project"), ...NO_PROJECT).document),
  ),
  read(
    "pages.deployments.list",
    `${PROJECTS}/{project}/deployments`,
    "pages:read",
    (call) => {
      const project = param(call, "project");
      need(call, "pages_project", "", project, ...NO_PROJECT);
      const env = call.query["env"];
      return list(
        documents(call, "pages_deployment", project)
          .reverse()
          .filter((entry) => env === undefined || entry["environment"] === env),
      );
    },
    pages(25, 25),
    { env: /^(?:production|preview)$/u },
  ),
  write(
    "pages.deployments.rollback",
    "POST",
    `${PROJECTS}/{project}/deployments/{deployment}/rollback`,
    "pages:write",
    null,
    (call) => {
      const project = param(call, "project");
      const target = latest(call, "pages_deployment", project, param(call, "deployment"));
      if (target === undefined) throw new ApiError(404, 8000009, "The deployment was not found.");
      if (
        target["environment"] !== "production" ||
        text(target["latest_stage"], "status") !== "success"
      ) {
        throw new ApiError(
          400,
          990_403,
          "Only a successful production deployment can be restored.",
        );
      }
      return change(() => {
        const id = call.newId("uuid");
        const next = { ...target, id, created_on: instant(call) };
        call.store.put(at(call, "pages_deployment", project, id), next);
        return next;
      });
    },
  ),
];

// --- Accounts and tokens ---------------------------------------------------------------------

const accounts: readonly Route[] = [
  // The environment answers these two from the credential itself.
  read("tokens.verify.user", "/user/tokens/verify", null, () => value(null)),
  read("tokens.verify.account", "/accounts/{account_id}/tokens/verify", null, () => value(null)),
  read(
    "accounts.list",
    "/accounts",
    "account_settings:read",
    (call) => list([accountDocument(call.account)]),
    pages(20, 50, null, 5),
    { name: WORD },
  ),
  read("accounts.get", "/accounts/{account_id}", "account_settings:read", (call) =>
    value(accountDocument(call.account)),
  ),
  read(
    "audit.list",
    "/accounts/{account_id}/logs/audit",
    "audit:read",
    (call) => {
      const since = Date.parse(call.query["since"] ?? "");
      const before = Date.parse(call.query["before"] ?? "");
      const found = documents(call, "audit_event", "").filter((event) => {
        const time = Date.parse(text(event["action"], "time") ?? "");
        return time >= since && time < before;
      });
      return list(call.query["direction"] === "asc" ? found : found.reverse());
    },
    { style: "cursor", items: null, size: "limit", fallback: 100, least: 1, most: 1000 },
    {
      direction: /^(?:asc|desc)$/u,
      since: /^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+Z)?$/u,
      before: /^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+Z)?$/u,
    },
  ),
];

function accountDocument(owner: Account): JsonObject {
  return { id: owner.id, name: owner.name, type: "standard" };
}

/** Routes that this file defines. `catalogue.ts` adds the rest. */
export const CORE_ROUTES: readonly Route[] = [
  ...accounts,
  ...zones,
  ...workers,
  ...storage,
  ...delivery,
];

/** The first argument the route does not accept, or `undefined` when all are accepted. */
export function checkArguments(
  route: Route,
  query: Readonly<Record<string, string>>,
  body: Json | undefined,
): string | undefined {
  const allowed: Record<string, RegExp> = { ...route.query };
  const { paging } = route;
  if (paging.style === "page") Object.assign(allowed, { page: COUNT, per_page: COUNT });
  if (paging.style === "cursor") {
    allowed[paging.next === "next_page_token" ? "page_token" : "cursor"] = WORD;
    if (paging.size !== null) allowed[paging.size] = COUNT;
  }
  for (const [name, given] of Object.entries(query)) {
    if (!Object.hasOwn(allowed, name)) return `query.${name}`;
    if (allowed[name]?.test(given) !== true) return `query.${name}`;
  }
  if (
    route.operation === "audit.list" &&
    (query["since"] === undefined || query["before"] === undefined)
  ) {
    return "query.since";
  }
  if (route.body === null) return body === undefined ? undefined : "body";
  // A read may go without its filter. A change without a body has lost it.
  const isOptional = !route.mutation && Object.keys(route.body).every((name) => name.endsWith("?"));
  if (body === undefined && isOptional) return undefined;
  if (!isObject(body)) return "body";
  const names = new Set(Object.keys(route.body).map((name) => name.replace(/\?$/u, "")));
  for (const name of Object.keys(body)) {
    if (!names.has(name)) return `body.${name}`;
  }
  for (const [name, check] of Object.entries(route.body)) {
    const optional = name.endsWith("?");
    const key = optional ? name.slice(0, -1) : name;
    const given = body[key];
    if (given === undefined && optional) continue;
    if (!check(given)) return `body.${key}`;
  }
  return undefined;
}
