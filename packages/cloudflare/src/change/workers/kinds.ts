import { isPlainObject, type Sha256 } from "@generatedart/contracts";
import { ALIAS_SCHEMA, ConnectorError, type ResourceRef } from "../../core/contracts/index.ts";
import type {
  ChangeKind,
  JsonObject,
  Observer,
  PlanDraft,
  Reader,
  State,
  StepCall,
} from "../planner/index.ts";
import {
  loadRelease,
  releaseTag,
  type ArtifactStore,
  type ReleaseBinding,
  type WorkerRelease,
} from "./release.ts";

/** Asks a deployed Worker how it is. `unknown` is not healthy. */
export type HealthCheck = (
  target: ResourceRef,
  /** The versions that get traffic, by label. */
  versions: readonly string[],
) => Promise<"healthy" | "unhealthy" | "unknown">;

type Share = { readonly version: string; readonly percent: number };
type Row = Readonly<Record<string, unknown>>;

const malformed = (what: string) => new ConnectorError("malformed_response", what);
const conflict = (what: string) => new ConnectorError("conflict", what);
const row = (value: unknown): Row => {
  if (!isPlainObject(value)) throw malformed("a Worker answer is not an object");
  return value;
};
const rows = (value: unknown): Row[] => {
  if (!Array.isArray(value)) throw malformed("a Worker answer is not a list");
  return value.map(row);
};
const RELEASE_TAG = /^ga-[0-9a-f]{16}$/;

interface Version {
  readonly id: string;
  readonly number: number;
  /** The tag of a release that this connector uploaded, or `v` and the version number. */
  readonly label: string;
}

/** Newest first. A tag that was used twice would be ambiguous, so it is refused. */
async function versionsOf(reader: Reader, target: ResourceRef): Promise<Version[]> {
  const found = rows(await reader.read("workers.versions.list", target)).map((version) => {
    const { id, number, annotations } = version;
    if (typeof id !== "string" || typeof number !== "number") throw malformed("a version is odd");
    const tag = isPlainObject(annotations) ? annotations["workers/tag"] : undefined;
    const isOurs = typeof tag === "string" && RELEASE_TAG.test(tag);
    return { id, number, label: isOurs ? tag : `v${number}` };
  });
  return found.toSorted((a, b) => b.number - a.number);
}

const idsByLabel = (versions: readonly Version[]): Record<string, string> => {
  const ids = new Map<string, string>();
  for (const { label, id } of versions) {
    if (ids.has(label)) throw conflict("two versions have the same release tag");
    ids.set(label, id);
  }
  return Object.fromEntries(ids);
};

const inOrder = (shares: readonly Share[]) =>
  shares.toSorted((a, b) => (a.version < b.version ? -1 : 1));

/** Which versions get which part of the traffic. Null if the Worker was never deployed. */
const traffic =
  (health: HealthCheck): Observer =>
  async (reader, target) => {
    const versions = await versionsOf(reader, target);
    const deployments = rows(await reader.read("workers.deployments.list", target));
    const [latest] = deployments.toSorted((a, b) =>
      String(a["created_on"]) < String(b["created_on"]) ? 1 : -1,
    );
    if (latest === undefined) return { state: null };
    const shares = rows(latest["versions"]).map((share) => {
      const { version_id: id, percentage: percent } = share;
      const version = versions.find((one) => one.id === id);
      if (typeof percent !== "number") throw malformed("a deployment is odd");
      return { version: version?.label ?? "gone", percent };
    });
    const answer = await health(
      target,
      shares.map(({ version }) => version),
    ).catch(() => "unknown" as const);
    return {
      state: { traffic: inOrder(shares) },
      outputs: idsByLabel(versions),
      problem: answer === "healthy" ? null : `the Worker is ${answer} after the deployment`,
    };
  };

/** Uploaded releases. `latest` is what secrets are inherited from. */
const uploads: Observer = async (reader, target) => {
  const versions = await versionsOf(reader, target);
  const releases = versions.filter(({ label }) => RELEASE_TAG.test(label));
  return {
    state: {
      latest: versions[0]?.label ?? null,
      releases: Object.fromEntries(releases.map(({ label }) => [label, true])),
    },
    outputs: idsByLabel(versions),
  };
};

const sharesOf = (state: State): readonly Share[] => {
  if (state === null) throw conflict("the Worker was never deployed; create it first");
  return state["traffic"] as unknown as Share[];
};

const deployCall = (target: ResourceRef, shares: readonly Share[], message: string): StepCall => ({
  ...{ operationId: "workers.deployments.create", target, params: {}, files: [] },
  body: {
    strategy: "percentage",
    versions: shares.map(({ version, percent }) => ({
      percentage: percent,
      version_id: { $see: "uploads", of: { ...target }, output: version },
    })),
    annotations: { "workers/message": message },
  },
  observer: "traffic",
  expected: { traffic: inOrder(shares).map((share) => ({ ...share })) },
  summary: shares.map(({ version, percent }) => `${percent}% to ${version}`).join(", "),
});

const LIMITS = [
  "stored data, Durable Object classes, routes, schedules and secrets are not rolled back",
  "resources that a former version is bound to are not restored",
];

/** Keeps one old version next to the new one, because the provider allows two. */
function share(before: readonly Share[], label: string, percent: number): Share[] {
  if (percent === 100) return [{ version: label, percent }];
  const others = before.filter(({ version }) => version !== label);
  const [old] = others;
  if (old === undefined || others.length > 1) {
    throw conflict("a partial rollout needs exactly one other version; finish the last one first");
  }
  return [
    { version: old.version, percent: 100 - percent },
    { version: label, percent },
  ];
}

/** The tag of the last Durable Object migration that was applied. */
async function migrationTag(reader: Reader, target: ResourceRef): Promise<string | null> {
  const scope: ResourceRef = { ...target, kind: "account", alias: target.scopeAlias };
  const scripts = rows(await reader.read("workers.scripts.list", scope));
  const script = scripts.find(
    ({ id }) =>
      typeof id === "string" && reader.aliasOf("worker", target.scopeAlias, id) === target.alias,
  );
  if (script === undefined) throw new ConnectorError("not_found", "no such Worker");
  return typeof script["migration_tag"] === "string" ? script["migration_tag"] : null;
}

const RESOURCES = {
  kv_namespace: ["kv.namespaces.list", "namespace_id", "id"],
  r2_bucket: ["r2.buckets.list", "bucket_name", "name"],
  d1: ["d1.databases.list", "id", "uuid"],
  queue: ["queues.list", "queue_name", "queue_name"],
} as const;

/** The provider refuses a version whose resources are gone. This finds out before. */
async function requireResources(
  reader: Reader,
  target: ResourceRef,
  bindings: readonly Row[],
): Promise<void> {
  const scope: ResourceRef = { ...target, kind: "account", alias: target.scopeAlias };
  for (const [type, [operation, field, id]] of Object.entries(RESOURCES)) {
    const wanted = bindings.filter((binding) => binding["type"] === type);
    if (wanted.length === 0) continue;
    const existing = new Set(rows(await reader.read(operation, scope)).map((one) => one[id]));
    const isGone = wanted.some((one) => !existing.has(one[field] ?? one["database_id"]));
    if (isGone) throw conflict(`the version needs a ${type} that does not exist any more`);
  }
}

const sent = (binding: ReleaseBinding): JsonObject => {
  const { type, name } = binding;
  const id = (key: string, placeholder: string) => {
    const of = "of" in binding ? { ...binding.of } : {};
    return { type, name, [key]: { $id: placeholder, of } };
  };
  switch (type) {
    case "plain_text":
      return { type, name, text: binding.text };
    // Without the value. Strict inheritance makes the provider refuse a missing one.
    case "secret_text":
      return { type: "inherit", name, version_id: "latest" };
    case "kv_namespace":
      return id("namespace_id", "namespace_id");
    case "r2_bucket":
      return id("bucket_name", "bucket_name");
    case "d1":
      return id("database_id", "database_id");
    case "service":
      return id("service", "script_name");
    case "queue":
      return { type, name, queue_name: binding.queueName };
    case "durable_object_namespace":
      return { type, name, class_name: binding.className };
  }
};

export interface WorkerKindPorts {
  readonly store: Pick<ArtifactStore, "get">;
  readonly health: HealthCheck;
}

/** The changes of #88. Register them with the planner. */
export function workerKinds({ store, health }: WorkerKindPorts): readonly ChangeKind[] {
  const observers = { traffic: traffic(health), uploads, settings };
  const base = { targetKind: "worker" as const, observers };

  const deploy: ChangeKind<{ releaseRef: Sha256; trafficPercent: number }> = {
    ...{ ...base, kind: "worker.deploy", baseline: "traffic" },
    spec: {
      type: "object",
      additionalProperties: false,
      required: ["releaseRef", "trafficPercent"],
      properties: {
        releaseRef: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        trafficPercent: { type: "integer", minimum: 0, maximum: 100 },
      },
    },
    async plan({ target, spec: { releaseRef, trafficPercent }, before, reader }) {
      const release = loadRelease(store, releaseRef);
      if (release.environment !== target.environment || release.target.alias !== target.alias) {
        throw new ConnectorError("plan_mismatch", "the release is for another Worker");
      }
      const current = sharesOf(before);
      if ((await migrationTag(reader, target)) !== release.migrationTag) {
        throw conflict("the release changes Durable Object classes; a gradual upload cannot");
      }
      const notes = await compare(reader, target, release);
      const label = releaseTag(releaseRef);
      const state = await reader.observe("uploads", target);
      const isUploaded = Object.hasOwn((state?.["releases"] ?? {}) as object, label);
      const steps: PlanDraft["steps"][number][] = [];
      if (!isUploaded) {
        steps.push({
          ...{ id: "upload", ...uploadCall(target, release, label) },
          ...{ recoverability: "inert", recovery: null },
          ...(notes.removed.length > 0 ? { risk: "HIGH" as const } : {}),
        });
      }
      const shares = trafficPercent > 0 ? share(current, label, trafficPercent) : current;
      if (JSON.stringify(inOrder(shares)) !== JSON.stringify(current)) {
        steps.push({
          ...{ id: "deploy", ...deployCall(target, shares, label) },
          recoverability: "reversible",
          recovery: deployCall(target, current, `undo ${label}`),
        });
      }
      return {
        steps,
        impact: {
          ...{ affects: [], notes: notes.all, quota: null, cost: null },
        },
        recoveryLimits: LIMITS,
      };
    },
  };

  const rollback: ChangeKind<{ knownVersionAlias: string }> = {
    ...{ ...base, kind: "worker.rollback", baseline: "traffic" },
    spec: {
      type: "object",
      additionalProperties: false,
      required: ["knownVersionAlias"],
      properties: { knownVersionAlias: ALIAS_SCHEMA },
    },
    async plan({ target, spec: { knownVersionAlias: alias }, before, reader }) {
      const ref: ResourceRef = { ...target, kind: "worker_version", alias };
      const wanted = row(await reader.read("workers.versions.get", ref));
      const version = (await versionsOf(reader, target)).find(({ id }) => id === wanted["id"]);
      // Also refuses a version of another Worker.
      if (version === undefined) throw conflict("the version is not one the Worker can return to");
      const resources = row(wanted["resources"]);
      const runtime = isPlainObject(resources["script_runtime"]) ? resources["script_runtime"] : {};
      if ((await migrationTag(reader, target)) !== (runtime["migration_tag"] ?? null)) {
        throw conflict("Durable Object classes changed since that version");
      }
      await requireResources(reader, target, rows(resources["bindings"] ?? []));
      const shares = [{ version: version.label, percent: 100 }];
      return {
        steps: [
          {
            ...{ id: "roll_back", ...deployCall(target, shares, `return to ${version.label}`) },
            recoverability: "reversible",
            recovery: deployCall(target, sharesOf(before), `undo return to ${version.label}`),
          },
        ],
        impact: {
          ...{ affects: [], quota: null, cost: null },
          notes: ["the code must still fit the data that newer versions wrote"],
        },
        recoveryLimits: LIMITS,
      };
    },
  };

  const configure: ChangeKind<{ observability: boolean; samplingRate: number; logpush: boolean }> =
    {
      ...{ ...base, kind: "worker.configure", baseline: "settings" },
      spec: {
        type: "object",
        additionalProperties: false,
        required: ["observability", "samplingRate", "logpush"],
        properties: {
          observability: { type: "boolean" },
          samplingRate: { type: "number", minimum: 0, maximum: 1 },
          logpush: { type: "boolean" },
        },
      },
      plan({ target, spec, before }) {
        if (before === null) throw conflict("the Worker has no settings");
        const old = before as typeof spec;
        return Promise.resolve({
          steps: isSame(old, spec)
            ? []
            : [
                {
                  ...{ id: "configure", ...settingsCall(target, spec) },
                  recoverability: "compensable",
                  recovery: settingsCall(target, old),
                },
              ],
          impact: {
            ...{ affects: [], quota: null, cost: null },
            notes: ["logs that were not kept meanwhile stay lost"],
          },
          recoveryLimits: ["the provider may keep a version for each change of settings"],
        });
      },
    };
  return [deploy, rollback, configure];
}

const isSame = (a: JsonObject, b: JsonObject) => Object.keys(b).every((key) => a[key] === b[key]);

const settings: Observer = async (reader, target) => {
  const { observability, logpush } = row(await reader.read("workers.settings.get", target));
  const logs = isPlainObject(observability) ? observability : {};
  return {
    state: {
      observability: logs["enabled"] === true,
      samplingRate: typeof logs["head_sampling_rate"] === "number" ? logs["head_sampling_rate"] : 1,
      logpush: logpush === true,
    },
  };
};

const settingsCall = (
  target: ResourceRef,
  spec: { observability: boolean; samplingRate: number; logpush: boolean },
): StepCall => ({
  ...{ operationId: "workers.settings.update", target, params: {}, files: [] },
  body: {
    settings: {
      observability: { enabled: spec.observability, head_sampling_rate: spec.samplingRate },
      logpush: spec.logpush,
    },
  },
  ...{ observer: "settings", expected: { ...spec }, summary: "logging settings" },
});

const uploadCall = (target: ResourceRef, release: WorkerRelease, label: string): StepCall => ({
  ...{ operationId: "workers.versions.create", target, params: { bindings_inherit: "strict" } },
  body: {
    metadata: {
      main_module: release.mainModule,
      compatibility_date: release.compatibilityDate,
      compatibility_flags: [...release.compatibilityFlags],
      bindings: release.bindings.map(sent),
      annotations: {
        "workers/tag": label,
        "workers/message": `commit ${release.source.commit.slice(0, 12)}`,
      },
    },
  },
  files: release.modules.map(({ name, contentType, digest }) => ({ name, contentType, digest })),
  ...{ observer: "uploads", expected: { releases: { [label]: true } } },
  summary: `upload ${label} without traffic`,
});

/** What the release changes about the bindings of the last uploaded version. */
async function compare(reader: Reader, target: ResourceRef, release: WorkerRelease) {
  const current = row(await reader.read("workers.settings.get", target));
  const old = new Map(rows(current["bindings"] ?? []).map((one) => [String(one["name"]), one]));
  for (const { type, name } of release.bindings) {
    if (type === "secret_text" && old.get(name)?.["type"] !== "secret_text") {
      throw conflict(`the secret ${name} is not set on the Worker`);
    }
  }
  const queues = release.bindings.filter((one) => one.type === "queue");
  if (queues.length > 0) {
    const scope: ResourceRef = { ...target, kind: "account", alias: target.scopeAlias };
    const existing = rows(await reader.read("queues.list", scope));
    for (const { queueName } of queues) {
      const queue = existing.find((one) => one["queue_name"] === queueName);
      const alias = reader.aliasOf("queue", target.scopeAlias, String(queue?.["queue_id"]));
      if (alias === null) throw new ConnectorError("policy_denied", "a queue is not granted here");
    }
  }
  const names = new Set(release.bindings.map(({ name }) => name));
  const removed = [...old.keys()].filter((name) => !names.has(name)).sort();
  const added = [...names].filter((name) => !old.has(name)).sort();
  const retyped = release.bindings.filter(
    ({ name, type }) => old.has(name) && old.get(name)?.["type"] !== type,
  );
  const list = (label: string, found: readonly string[]) =>
    found.length === 0 ? [] : [`${label}: ${found.join(", ")}`];
  return {
    removed: [...removed, ...retyped.map(({ name }) => name)],
    all: [
      ...list("bindings removed", removed),
      ...list("bindings added", added),
      ...list("bindings of another type", retyped.map(({ name }) => name).sort()),
      ...list("configured but not applied by this plan", release.notApplied),
    ],
  };
}
