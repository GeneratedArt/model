import { sha256 } from "@generatedart/contracts";
import type {
  ChangeKind,
  JsonObject,
  Observer,
  State,
  StepCall,
  StepDraft,
} from "../../change/planner/index.ts";
import type { ResourceKind, ResourceRef } from "../../core/contracts/index.ts";
import type { JsonObject as MockJson, MockCloudflare } from "../mock/index.ts";
import { accountByAlias } from "../mock/index.ts";

/**
 * Changes for testing the planner and executor. They stand in for the kinds of the lanes
 * (#88, #89, #90, #94) and are not meant for use.
 */
export interface Drill {
  readonly kind: ChangeKind;
  readonly target: ResourceRef;
  readonly spec: JsonObject;
  readonly steps: readonly DrillStep[];
}

/** What a step does to the provider, written as a plain request and not taken from the plan. */
export interface DrillStep {
  /** The mock's name for the operation, for planting faults. */
  readonly operation: string;
  readonly raw: (mock: MockCloudflare) => Raw;
  /** Somebody else changes the same thing. */
  readonly foreign: (mock: MockCloudflare) => Raw;
  /** It has no effect while the later steps are missing, so nobody has to undo it. */
  readonly inert?: boolean;
}

export interface Raw {
  readonly method: string;
  readonly path: string;
  readonly body?: MockJson;
}

const alpha = accountByAlias("alpha");
const A = `/accounts/${alpha.id}`;
const zone = alpha.zones.find(({ alias }) => alias === "alpha-main");
if (zone === undefined) throw new Error("the seed has no main zone");
const Z = `/zones/${zone.id}`;

const ref = (kind: ResourceKind, alias: string, scopeAlias = "alpha"): ResourceRef => ({
  ...{ kind, alias, scopeAlias, environment: "development" },
});
const account = ref("account", "alpha");
const closed = { type: "object", additionalProperties: false, required: [], properties: {} };
const impact = { affects: [], notes: [], quota: null, cost: null };
const CODE = 'export default { fetch: () => new Response("drill") };';
export const ARTIFACTS: ReadonlyMap<string, Uint8Array> = new Map([
  [sha256(CODE), Buffer.from(CODE)],
]);

const call = (
  operationId: string,
  target: ResourceRef,
  observer: string,
  body: JsonObject,
  expected: State,
): StepCall => ({
  ...{ operationId, target, observer, body, expected, params: {}, files: [] },
  summary: operationId,
});

type Item = Readonly<Record<string, unknown>>;
const textOf = (item: Item | null | undefined, field: string): string => {
  const value = item?.[field];
  if (typeof value !== "string") throw new Error(`a drill needs ${field}`);
  return value;
};
const items = (value: unknown): readonly Item[] => value as readonly Item[];

// --- A Worker release: an upload without traffic, then the switch -----------------------------

const worker = ref("worker", "gallery-api");
const numberOf = (item: Item) => Number(item["number"]);

const versions: Observer = async (reader, target) => {
  const found = items(await reader.read("workers.versions.list", target));
  const outputs = Object.fromEntries(
    found.map((v) => [`v${String(v["number"])}`, String(v["id"])]),
  );
  return { state: { newest: Math.max(0, ...found.map(numberOf)) }, outputs };
};
const traffic: Observer = async (reader, target) => {
  const [current] = items(await reader.read("workers.deployments.list", target));
  const [first, second] = items(current?.["versions"] ?? []);
  // A version that serves only a part of the requests is not the one that serves.
  if (second !== undefined || first?.["percentage"] !== 100) return { state: { version: null } };
  const found = items(await reader.read("workers.versions.list", target));
  const version = found.find(({ id }) => id === first["version_id"]);
  if (version === undefined) return { state: { version: null } };
  return { state: { version: numberOf(version) } };
};
const serve = (number: number): StepCall =>
  call(
    "workers.deployments.create",
    worker,
    "traffic",
    {
      strategy: "percentage",
      versions: [
        {
          version_id: { $see: "versions", of: worker, output: `v${String(number)}` },
          percentage: 100,
        },
      ],
    } as unknown as JsonObject,
    { version: number },
  );

const release: ChangeKind = {
  ...{ kind: "drill.release", targetKind: "worker", spec: closed, baseline: "traffic" },
  observers: { versions, traffic },
  plan: async ({ target, before, reader }) => {
    const newest = Number((await reader.observe("versions", target))?.["newest"]) + 1;
    const upload: StepDraft = {
      ...call(
        "workers.versions.create",
        target,
        "versions",
        { metadata: { main_module: "index.js", compatibility_date: "2025-12-01" } },
        { newest },
      ),
      files: [
        { name: "index.js", contentType: "application/javascript+module", digest: sha256(CODE) },
      ],
      ...{ id: "upload", recoverability: "inert", recovery: null },
    };
    const deploy: StepDraft = {
      ...{ ...serve(newest), id: "deploy", recoverability: "reversible" },
      recovery: serve(Number(before?.["version"])),
    };
    return { steps: [upload, deploy], impact, recoveryLimits: ["stored data is not rolled back"] };
  },
};

const rawVersion = (text: string): Raw => ({
  ...{ method: "POST", path: `${A}/workers/scripts/gallery-api/versions` },
  body: {
    metadata: { main_module: "index.js", compatibility_date: "2025-12-01" },
    modules: { "index.js": text },
  },
});
const rawDeploy = (mock: MockCloudflare, wanted: number | "newest"): Raw => {
  const all = mock.store
    .listLatest("worker_version", "alpha", "gallery-api")
    .map(({ document }) => document)
    .sort((a, b) => Number(b["number"]) - Number(a["number"]));
  const version = wanted === "newest" ? all[0] : all.find((one) => one["number"] === wanted);
  return {
    ...{ method: "POST", path: `${A}/workers/scripts/gallery-api/deployments` },
    body: {
      strategy: "percentage",
      versions: [{ version_id: version?.["id"] ?? "", percentage: 100 }],
    },
  };
};

// --- Storage: three things that can be deleted again -------------------------------------------

const inList =
  (operationId: string, field: string): Observer =>
  async (reader, { alias }) => {
    const found = items(await reader.read(operationId, account)).some(
      (one) => one[field] === alias,
    );
    return { state: found ? { exists: true } : null };
  };
const STORES = [
  {
    ...{
      kind: "kv_namespace" as const,
      name: "drill-space",
      field: "title",
      path: `${A}/storage/kv/namespaces`,
    },
    ...{ list: "kv.namespaces.list", create: "kv.namespaces.create", drop: "kv.namespaces.delete" },
  },
  {
    ...{
      kind: "d1_database" as const,
      name: "drill-data",
      field: "name",
      path: `${A}/d1/database`,
    },
    ...{ list: "d1.databases.list", create: "d1.databases.create", drop: "d1.databases.delete" },
  },
  {
    ...{ kind: "r2_bucket" as const, name: "drill-files", field: "name", path: `${A}/r2/buckets` },
    ...{ list: "r2.buckets.list", create: "r2.buckets.create", drop: "r2.buckets.delete" },
  },
] as const;

const storage: ChangeKind = {
  ...{ kind: "drill.storage", targetKind: "kv_namespace", spec: closed, baseline: "kv_namespace" },
  observers: Object.fromEntries(STORES.map(({ kind, list, field }) => [kind, inList(list, field)])),
  plan: () =>
    Promise.resolve({
      steps: STORES.map(({ kind, name, create, drop, field }): StepDraft => {
        const target = ref(kind, name);
        return {
          ...call(create, target, kind, { [field]: name }, { exists: true }),
          ...{ id: kind, recoverability: "compensable" },
          recovery: call(drop, target, kind, {}, null),
        };
      }),
      ...{ impact, recoveryLimits: ["data written meanwhile is lost with the store"] },
    }),
};

// --- A queue: create it, configure it --------------------------------------------------------

const queue = ref("queue", "drill-queue");
const queueState: Observer = async (reader, { alias }) => {
  const found = items(await reader.read("queues.list", account)).find(
    (one) => one["queue_name"] === alias,
  );
  if (found === undefined) return { state: null };
  return { state: { delay: Number((found["settings"] as Item)["delivery_delay"]) } };
};
const delay = (seconds: number): StepCall =>
  call(
    "queues.update",
    queue,
    "queue",
    { settings: { delivery_delay: seconds } },
    { delay: seconds },
  );

const messaging: ChangeKind = {
  ...{ kind: "drill.queue", targetKind: "queue", spec: closed, baseline: "queue" },
  observers: { queue: queueState },
  plan: () =>
    Promise.resolve({
      steps: [
        {
          ...call("queues.create", queue, "queue", { queue_name: queue.alias }, { delay: 0 }),
          ...{ id: "create", recoverability: "compensable" },
          recovery: call("queues.delete", queue, "queue", {}, null),
        },
        { ...delay(5), id: "configure", recoverability: "reversible", recovery: delay(0) },
      ],
      ...{ impact, recoveryLimits: ["messages in the queue are lost with it"] },
    }),
};
const rawQueue = (mock: MockCloudflare): string => {
  const found = mock.store
    .listLatest("queue", "alpha", "")
    .find(({ document }) => document["queue_name"] === queue.alias);
  return `${A}/queues/${textOf(found?.document, "queue_id")}`;
};

// --- DNS and a zone setting: both high risk ----------------------------------------------------

const host = zone.name;
const record = ref("dns_record", host.replaceAll(".", "-"), "alpha-main");
const inZone = ref("zone", "alpha-main", "alpha-main");
const recordState: Observer = async (reader) => {
  const found = items(
    await reader.read("dns.records.list", inZone, { "name.exact": host, type: "A" }),
  );
  if (found.length > 1) return { state: { records: found.length } };
  return { state: found[0] === undefined ? null : { content: String(found[0]["content"]) } };
};
const point = (content: string): StepCall =>
  call("dns.records.update", record, "record", { content }, { content });

const dns: ChangeKind = {
  ...{ kind: "drill.dns", targetKind: "dns_record", spec: closed, baseline: "record" },
  observers: { record: recordState },
  plan: ({ before }) =>
    Promise.resolve({
      steps: [
        {
          ...{ ...point("192.0.2.200"), id: "point", recoverability: "reversible" },
          recovery: point(textOf(before, "content")),
        },
      ],
      ...{ impact, recoveryLimits: ["resolvers may keep the old answer for a while"] },
    }),
};
const rawRecord = (mock: MockCloudflare, content: string): Raw => {
  const found = mock.store
    .listLatest("dns_record", "alpha", zone.id)
    .find(({ document }) => document["name"] === host);
  const path = `${Z}/dns_records/${textOf(found?.document, "id")}`;
  return { method: "PATCH", path, body: { content } };
};

const setting = ref("zone_setting", "min_tls_version", "alpha-main");
const settingState: Observer = async (reader, target) => {
  const found = (await reader.read("zones.settings.get", target)) as Item;
  return { state: { value: String(found["value"]) } };
};
const tls = (value: string): StepCall =>
  call("zones.settings.update", setting, "setting", { value }, { value });

const zoneSetting: ChangeKind = {
  ...{ kind: "drill.setting", targetKind: "zone_setting", spec: closed, baseline: "setting" },
  observers: { setting: settingState },
  plan: ({ before }) =>
    Promise.resolve({
      steps: [
        {
          ...{ ...tls("1.3"), id: "tls", recoverability: "reversible" },
          recovery: tls(textOf(before, "value")),
        },
      ],
      ...{ impact, recoveryLimits: [] },
    }),
};
const rawSetting = (value: string): Raw => ({
  ...{ method: "PATCH", path: `${Z}/settings/min_tls_version`, body: { value } },
});

/** Deletes a seeded queue. Nothing brings its messages back, so there is no recovery. */
const doomed = ref("queue", "mint-events");
export const RETIRE: Drill = {
  kind: {
    ...{ kind: "drill.retire", targetKind: "queue", spec: closed, baseline: "queue" },
    observers: { queue: queueState },
    plan: () =>
      Promise.resolve({
        steps: [
          {
            ...call("queues.delete", doomed, "queue", {}, null),
            ...{ id: "delete", recoverability: "irreversible", recovery: null },
          },
        ],
        ...{ impact, recoveryLimits: ["nothing is recovered"] },
      }),
  },
  ...{ target: doomed, spec: {}, steps: [] },
};

/** A step that can be undone, and then one that cannot. */
export const MIXED: Drill = {
  kind: {
    ...{ kind: "drill.mixed", targetKind: "queue", spec: closed, baseline: "queue" },
    observers: { queue: queueState },
    plan: () =>
      Promise.resolve({
        steps: [
          {
            ...call("queues.create", queue, "queue", { queue_name: queue.alias }, { delay: 0 }),
            ...{ id: "create", recoverability: "compensable" },
            recovery: call("queues.delete", queue, "queue", {}, null),
          },
          {
            ...call("queues.delete", doomed, "queue", {}, null),
            ...{ id: "delete", recoverability: "irreversible", recovery: null },
          },
        ],
        ...{ impact, recoveryLimits: ["the deleted queue is gone"] },
      }),
  },
  ...{ target: queue, spec: {}, steps: [] },
};

export const DRILLS: readonly Drill[] = [
  {
    ...{ kind: release, target: worker, spec: {} },
    steps: [
      {
        ...{ operation: "workers.versions.create", inert: true },
        raw: () => rawVersion(CODE),
        foreign: () => rawVersion("export default {};"),
      },
      {
        operation: "workers.deployments.create",
        raw: (mock) => rawDeploy(mock, "newest"),
        foreign: (mock) => rawDeploy(mock, 3),
      },
    ],
  },
  {
    ...{ kind: storage, target: ref("kv_namespace", STORES[0].name), spec: {} },
    steps: STORES.map(({ name, create, path, field }) => {
      const raw = (): Raw => ({ method: "POST", path, body: { [field]: name } });
      return { operation: create, raw, foreign: raw };
    }),
  },
  {
    ...{ kind: messaging, target: queue, spec: {} },
    steps: [
      {
        operation: "queues.create",
        raw: () => ({ method: "POST", path: `${A}/queues`, body: { queue_name: queue.alias } }),
        foreign: () => ({ method: "POST", path: `${A}/queues`, body: { queue_name: queue.alias } }),
      },
      {
        operation: "queues.update",
        raw: (mock) => ({
          ...{ method: "PATCH", path: rawQueue(mock), body: { settings: { delivery_delay: 5 } } },
        }),
        foreign: (mock) => ({
          ...{ method: "PATCH", path: rawQueue(mock), body: { settings: { delivery_delay: 99 } } },
        }),
      },
    ],
  },
  {
    ...{ kind: dns, target: record, spec: {} },
    steps: [
      {
        operation: "dns.records.patch",
        raw: (mock) => rawRecord(mock, "192.0.2.200"),
        foreign: (mock) => rawRecord(mock, "192.0.2.201"),
      },
    ],
  },
  {
    ...{ kind: zoneSetting, target: setting, spec: {} },
    steps: [
      {
        operation: "zones.settings.patch",
        raw: () => rawSetting("1.3"),
        foreign: () => rawSetting("1.1"),
      },
    ],
  },
];
