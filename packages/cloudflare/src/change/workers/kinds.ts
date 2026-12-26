import { isPlainObject, type Sha256 } from "@generatedart/contracts";
import { ALIAS_SCHEMA, ConnectorError, type ResourceRef } from "../../core/contracts/index.ts";
import {
  accountOf,
  conflict,
  row,
  rows,
  type ChangeKind,
  type JsonObject,
  type Observer,
  type PlanDraft,
  type Reader,
  type State,
  type StepCall,
  type Row,
} from "../planner/index.ts";
import {
  KIND_OF,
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

const malformed = (what: string) => new ConnectorError("malformed_response", what);
/** Stands for a deployed version that the list of versions does not have. */
const GONE = "gone";
/** Only this many of the newest versions can get traffic. */
const DEPLOYABLE = 100;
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

/** Texts for one instant can differ in precision, so they do not sort by themselves. */
function instantOf(value: unknown): number {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) throw malformed("a deployment has no time");
  return at;
}

/** Refuses if a version that this change or its way back needs is too old for traffic. */
async function requireDeployable(
  reader: Reader,
  target: ResourceRef,
  labels: readonly string[],
  uploads = 0,
): Promise<void> {
  const versions = await versionsOf(reader, target);
  const old = versions.slice(DEPLOYABLE - uploads).map(({ label }) => label);
  if (labels.some((label) => old.includes(label))) {
    throw conflict(`only the ${DEPLOYABLE} newest versions can get traffic, and one is older`);
  }
}

const inOrder = (shares: readonly Share[]) =>
  shares.toSorted((a, b) => (a.version < b.version ? -1 : 1));

/** The versions that get traffic now, by the provider's ID. Null if it was never deployed. */
export async function servedNow(
  reader: Reader,
  target: ResourceRef,
): Promise<readonly { readonly id: unknown; readonly percent: number }[] | null> {
  const deployments = rows(await reader.read("workers.deployments.list", target));
  const [latest] = deployments
    .map((one) => ({ one, at: instantOf(one["created_on"]) }))
    .toSorted((a, b) => b.at - a.at)
    .map(({ one }) => one);
  if (latest === undefined) return null;
  return rows(latest["versions"]).map(({ version_id: id, percentage: percent }) => {
    if (typeof percent !== "number") throw malformed("a deployment is odd");
    return { id, percent };
  });
}

/** Which versions get which part of the traffic. Null if the Worker was never deployed. */
const traffic =
  (health: HealthCheck): Observer =>
  async (reader, target) => {
    const versions = await versionsOf(reader, target);
    const served = await servedNow(reader, target);
    if (served === null) return { state: null };
    const shares = served.map(({ id, percent }) => {
      const version = versions.find((one) => one.id === id);
      return { version: version?.label ?? GONE, percent };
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
  const shares = state["traffic"] as unknown as Share[];
  if (shares.some(({ version }) => version === GONE)) {
    throw conflict("a version that has traffic is not listed any more, so nothing leads back");
  }
  return shares;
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

const labelsOf = (shares: readonly Share[]) => shares.map(({ version }) => version);

const WAY_BACK = ["the former code must still fit the data that the new one wrote"];

/** Keeps one old version next to the new one, because the provider allows two. */
function share(before: readonly Share[], label: string, percent: number): readonly Share[] {
  if (percent === 0 && !labelsOf(before).includes(label)) return before;
  if (percent === 100) return [{ version: label, percent }];
  const others = before.filter(({ version }) => version !== label);
  const [old] = others;
  if (old === undefined || others.length > 1) {
    throw conflict("a partial rollout needs exactly one other version; finish the last one first");
  }
  if (percent === 0) return [{ version: old.version, percent: 100 }];
  return [
    { version: old.version, percent: 100 - percent },
    { version: label, percent },
  ];
}

/** The tag of the last Durable Object migration that was applied. */
async function migrationTag(reader: Reader, target: ResourceRef): Promise<string | null> {
  const scope = accountOf(target);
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
  service: ["workers.scripts.list", "service", "id"],
} as const;
/** These lead to nothing outside the version. */
const SELF_CONTAINED = new Set(["plain_text", "json", "secret_text", "version_metadata"]);

/** Bindings to something that `requireResources` cannot look for. */
const unchecked = (bindings: readonly Row[]): readonly string[] =>
  bindings
    .filter(({ type, script_name: script }) => {
      if (type === "durable_object_namespace") return script !== undefined;
      return !SELF_CONTAINED.has(String(type)) && !Object.hasOwn(RESOURCES, String(type));
    })
    .map(({ name }) => String(name))
    .toSorted();

/** The provider refuses a version whose resources are gone. This finds out before. */
async function requireResources(
  reader: Reader,
  target: ResourceRef,
  bindings: readonly Row[],
): Promise<void> {
  const scope = accountOf(target);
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
  const serving = async (reader: Reader, target: ResourceRef) =>
    labelsOf(sharesOf(await reader.observe("traffic", target)));

  /** What must hold for a release until its last step is sent. */
  const requireFit = async (
    reader: Reader,
    target: ResourceRef,
    releaseRef: Sha256,
    current: readonly string[],
  ) => {
    const release = loadRelease(store, releaseRef);
    if ((await migrationTag(reader, target)) !== release.migrationTag) {
      throw conflict("the release changes Durable Object classes; a gradual upload cannot");
    }
    await requireInherited(reader, target, release);
    const label = releaseTag(releaseRef);
    const releases = (await reader.observe("uploads", target))?.["releases"] ?? {};
    const isUploaded = Object.hasOwn(releases as object, label);
    await requireDeployable(reader, target, [...current, label], isUploaded ? 0 : 1);
    return isUploaded;
  };

  /** The version to return to, if the provider would still accept it. */
  const requireVersion = async (
    reader: Reader,
    target: ResourceRef,
    alias: string,
    current: readonly string[],
  ) => {
    const ref: ResourceRef = { ...target, kind: "worker_version", alias };
    const wanted = row(await reader.read("workers.versions.get", ref));
    const version = (await versionsOf(reader, target)).find(({ id }) => id === wanted["id"]);
    // Also refuses a version of another Worker.
    if (version === undefined) throw conflict("the version is not one the Worker can return to");
    await requireDeployable(reader, target, [...current, version.label]);
    const resources = row(wanted["resources"]);
    const runtime = isPlainObject(resources["script_runtime"]) ? resources["script_runtime"] : {};
    if ((await migrationTag(reader, target)) !== (runtime["migration_tag"] ?? null)) {
      throw conflict("Durable Object classes changed since that version");
    }
    const bindings = rows(resources["bindings"]);
    await requireResources(reader, target, bindings);
    return { version, bindings };
  };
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
    screen({ target, spec }) {
      if (spec === null) return;
      const release = loadRelease(store, spec.releaseRef);
      if (release.environment !== target.environment || release.target.alias !== target.alias) {
        throw new ConnectorError("plan_mismatch", "the release is for another Worker");
      }
    },
    async plan({ target, spec: { releaseRef, trafficPercent }, before, reader }) {
      const release = loadRelease(store, releaseRef);
      const current = sharesOf(before);
      const isUploaded = await requireFit(reader, target, releaseRef, labelsOf(current));
      const label = releaseTag(releaseRef);
      const steps: PlanDraft["steps"][number][] = [];
      if (!isUploaded) {
        steps.push({
          ...{ id: "upload", ...uploadCall(target, release, label) },
          ...{ recoverability: "inert", recovery: null },
        });
      }
      const shares = share(current, label, trafficPercent);
      const others = labelsOf(current).filter((version) => version !== label);
      const isRetreat = trafficPercent === 0 && others.length < current.length;
      const bindings = isRetreat
        ? { isRisky: false, notes: [] }
        : await compare(reader, target, others, ofRelease(release));
      if (JSON.stringify(inOrder(shares)) !== JSON.stringify(current)) {
        steps.push({
          ...{ id: "deploy", ...deployCall(target, shares, label) },
          ...(bindings.isRisky ? { risk: "HIGH" as const } : {}),
          recoverability: "reversible",
          recovery: { ...deployCall(target, current, `undo ${label}`), notes: WAY_BACK },
        });
      }
      return {
        steps,
        impact: {
          ...{ affects: [], quota: null, cost: null },
          notes: [
            ...bindings.notes,
            ...(release.notApplied.length === 0
              ? []
              : [`configured but not applied by this plan: ${release.notApplied.join(", ")}`]),
          ],
        },
        recoveryLimits: LIMITS,
      };
    },
    async recheck({ target, spec: { releaseRef }, reader }) {
      await requireFit(reader, target, releaseRef, await serving(reader, target));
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
    screen({ target, spec, isGranted }) {
      if (spec === null) return;
      if (!isGranted({ ...target, kind: "worker_version", alias: spec.knownVersionAlias })) {
        throw new ConnectorError("policy_denied", "the version is not granted");
      }
    },
    async plan({ target, spec: { knownVersionAlias: alias }, before, reader }) {
      const current = sharesOf(before);
      const { version, bindings: wantedBindings } = await requireVersion(
        ...([reader, target, alias, labelsOf(current)] as const),
      );
      const missed = unchecked(wantedBindings);
      const others = labelsOf(current).filter((label) => label !== version.label);
      const bindings = await compare(
        ...([reader, target, others] as const),
        ofProvider(reader, target, wantedBindings),
      );
      const shares = [{ version: version.label, percent: 100 }];
      return {
        steps: [
          {
            ...{ id: "roll_back", ...deployCall(target, shares, `return to ${version.label}`) },
            ...(bindings.isRisky ? { risk: "HIGH" as const } : {}),
            recoverability: "reversible",
            recovery: {
              ...deployCall(target, current, `undo return to ${version.label}`),
              notes: ["traffic goes back to the versions that were left"],
            },
          },
        ],
        impact: {
          ...{ affects: [], quota: null, cost: null },
          notes: [
            "the code must still fit the data that newer versions wrote",
            ...bindings.notes,
            ...(missed.length === 0
              ? []
              : [`not checked whether these still lead somewhere: ${missed.join(", ")}`]),
          ],
        },
        recoveryLimits: LIMITS,
      };
    },
    async recheck({ target, spec: { knownVersionAlias: alias }, reader }) {
      await requireVersion(reader, target, alias, await serving(reader, target));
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
        const { others, ...old } = before as typeof spec & { others: readonly string[] };
        if (others.length > 0) {
          throw conflict("the Worker has log settings that this change does not know");
        }
        return Promise.resolve({
          steps: isSame(old, spec)
            ? []
            : [
                {
                  ...{ id: "configure", ...settingsCall(target, spec) },
                  recoverability: "compensable",
                  recovery: {
                    ...settingsCall(target, old),
                    notes: ["logs that the former settings do not keep are lost from then on"],
                  },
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
      // Sending `observability` could remove these, and they could not be brought back.
      others: Object.keys(logs)
        .filter((key) => key !== "enabled" && key !== "head_sampling_rate")
        .toSorted(),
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

/** What a binding leads to, by name. Only compared, never shown: it can hold a provider ID. */
type Bindings = ReadonlyMap<string, { readonly type: string; readonly leadsTo: string }>;

const ofRelease = (release: WorkerRelease): Bindings =>
  new Map(
    release.bindings.map((binding) => {
      const { type, name } = binding;
      if ("of" in binding) return [name, { type, leadsTo: `alias ${binding.of.alias}` }];
      if (type === "plain_text") return [name, { type, leadsTo: binding.text }];
      if (type === "queue") return [name, { type, leadsTo: binding.queueName }];
      const isClass = type === "durable_object_namespace";
      return [name, { type, leadsTo: isClass ? binding.className : "" }];
    }),
  );

const ofProvider = (reader: Reader, target: ResourceRef, bindings: readonly Row[]): Bindings =>
  new Map(
    bindings.map((one) => {
      const [type, name] = [String(one["type"]), String(one["name"])];
      const text = (...keys: string[]) => {
        const found = keys.map((key) => one[key]).find((value) => typeof value === "string");
        return typeof found === "string" ? found : "unknown";
      };
      if (type === "plain_text") return [name, { type, leadsTo: text("text") }];
      if (type === "queue") return [name, { type, leadsTo: text("queue_name") }];
      if (type === "secret_text") return [name, { type, leadsTo: "" }];
      if (type === "durable_object_namespace") {
        return [name, { type, leadsTo: text("class_name") }];
      }
      if (!Object.hasOwn(KIND_OF, type)) return [name, { type, leadsTo: "unknown" }];
      const id = text("namespace_id", "bucket_name", "database_id", "id", "service");
      const kind = KIND_OF[type as keyof typeof KIND_OF];
      const alias = reader.aliasOf(kind, target.scopeAlias, id);
      return [name, { type, leadsTo: alias === null ? `foreign ${id}` : `alias ${alias}` }];
    }),
  );

/** The bindings of a version, or null if they cannot be read. */
async function bindingsOf(
  reader: Reader,
  target: ResourceRef,
  versions: readonly Version[],
  label: string,
): Promise<Bindings | null> {
  // The settings of a Worker are those of its newest version.
  if (versions[0]?.label === label) {
    const { bindings } = row(await reader.read("workers.settings.get", target));
    return ofProvider(reader, target, rows(bindings));
  }
  // Another version can only be read by an alias, which few of them have.
  const id = versions.find((version) => version.label === label)?.id ?? "";
  const alias = reader.aliasOf("worker_version", target.scopeAlias, id);
  if (alias === null) return null;
  const ref: ResourceRef = { ...target, kind: "worker_version", alias };
  const { bindings } = row(row(await reader.read("workers.versions.get", ref))["resources"]);
  return ofProvider(reader, target, rows(bindings));
}

/** What moving traffic to `next` changes about the bindings, against every version that has it. */
async function compare(
  reader: Reader,
  target: ResourceRef,
  serving: readonly string[],
  next: Bindings,
): Promise<{ readonly isRisky: boolean; readonly notes: readonly string[] }> {
  const versions = await versionsOf(reader, target);
  const changes = new Map<string, Set<string>>(
    ["removed", "added", "of another type", "that lead elsewhere"].map((key) => [key, new Set()]),
  );
  const variables = new Set<string>();
  let isUnknown = false;
  for (const label of serving) {
    const old = await bindingsOf(reader, target, versions, label);
    if (old === null) {
      isUnknown = true;
      continue;
    }
    for (const name of old.keys()) if (!next.has(name)) changes.get("removed")?.add(name);
    for (const [name, { type, leadsTo }] of next) {
      const before = old.get(name);
      if (before === undefined) changes.get("added")?.add(name);
      else if (before.type !== type) changes.get("of another type")?.add(name);
      else if (before.leadsTo === leadsTo) continue;
      else if (type === "plain_text") variables.add(name);
      else changes.get("that lead elsewhere")?.add(name);
    }
  }
  const shown = (names: ReadonlySet<string>) => [...names].sort().join(", ");
  return {
    isRisky: isUnknown || [...changes].some(([key, names]) => key !== "added" && names.size > 0),
    notes: [
      ...[...changes].flatMap(([key, names]) =>
        names.size === 0 ? [] : [`bindings ${key}: ${shown(names)}`],
      ),
      ...(variables.size === 0 ? [] : [`variables with another value: ${shown(variables)}`]),
      ...(isUnknown
        ? ["the bindings of a version that has traffic cannot be read, so some may be lost"]
        : []),
    ],
  };
}

/** Refuses a release whose secrets or queues are not there. */
async function requireInherited(
  reader: Reader,
  target: ResourceRef,
  release: WorkerRelease,
): Promise<void> {
  const current = row(await reader.read("workers.settings.get", target));
  const old = new Map(rows(current["bindings"]).map((one) => [String(one["name"]), one]));
  for (const { type, name } of release.bindings) {
    if (type === "secret_text" && old.get(name)?.["type"] !== "secret_text") {
      throw conflict(`the secret ${name} is not set on the Worker`);
    }
  }
  const queues = release.bindings.filter((one) => one.type === "queue");
  if (queues.length === 0) return;
  const scope = accountOf(target);
  const existing = rows(await reader.read("queues.list", scope));
  for (const { queueName } of queues) {
    const queue = existing.find((one) => one["queue_name"] === queueName);
    const alias = reader.aliasOf("queue", target.scopeAlias, String(queue?.["queue_id"]));
    if (alias === null) throw new ConnectorError("policy_denied", "a queue is not granted here");
  }
}
