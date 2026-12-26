import { sha256 } from "@generatedart/contracts";
import type { ResourceRef } from "@generatedart/cloudflare";
import { fixtureContext, fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import {
  buildRelease,
  workerKinds,
  type BuildCommand,
  type HealthCheck,
} from "@generatedart/cloudflare/change/workers";
import { FixtureCloud, Refusal, setup } from "../support/cloud.ts";

// An invented Worker with two versions, its bindings and a build that never runs anything.

export const COMMIT = "c".repeat(40);
export const KV_ID = "a1".repeat(16);
export const OTHER_KV_ID = "b2".repeat(16);
export const LOCK = "packages:\n\n  wrangler@4.177.0:\n    resolution: {}\n";
export const worker = fixtureRef();
export const versionRef = (alias: string): ResourceRef =>
  fixtureRef({ kind: "worker_version", alias });

export const CONFIG = {
  name: "api",
  main: "src/index.ts",
  compatibility_date: "2026-11-01",
  compatibility_flags: ["nodejs_compat"],
  vars: { MODE: "top" },
  env: {
    dev: {
      vars: { MODE: "dev" },
      kv_namespaces: [{ binding: "CACHE", id: KV_ID }],
      secrets: { required: ["SIGNING"] },
    },
  },
};

export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Version {
  id: string;
  number: number;
  annotations: Record<string, string>;
  bindings: { type: string; name: string; [key: string]: unknown }[];
  tag: string | null;
  body: string;
}

const bindings = () => [
  { type: "kv_namespace", name: "CACHE", namespace_id: KV_ID },
  { type: "plain_text", name: "MODE", text: "old" },
  { type: "secret_text", name: "SIGNING" },
];

export function world(options: { health?: HealthCheck; environment?: "production" } = {}) {
  const versions: Version[] = [1, 2].map((number) => ({
    ...{ id: uuid(number), number, annotations: {}, bindings: bindings(), tag: null, body: "" },
  }));
  /** Uploads that somebody else made meanwhile. */
  const uploadMore = (count: number) => {
    for (let number = state.versions.length + 1; count > 0; number += 1, count -= 1) {
      state.versions.push({
        ...{ id: uuid(number), number, annotations: {}, bindings: bindings(), tag: null, body: "" },
      });
    }
  };
  const deployments = [
    { created_on: "2026-01-01T00:00:00Z", versions: [{ version_id: uuid(2), percentage: 100 }] },
  ];
  const state = {
    ...{ versions, deployments, migrationTag: null as string | null, kv: [KV_ID] },
    logs: {
      observability: { enabled: false, head_sampling_rate: 1 } as Record<string, unknown>,
      logpush: false,
    },
    queues: [{ queue_name: "jobs", queue_id: "queue-1" }],
    buckets: [{ name: "captures" }],
    databases: [{ uuid: uuid(900) }],
    others: ["mail"],
  };
  const latest = () => state.versions.at(-1) ?? { bindings: [] };
  const S = "/accounts/*/workers/scripts";
  const cloud = new FixtureCloud({
    [`GET ${S}`]: () => [
      { id: "api-dev", migration_tag: state.migrationTag ?? undefined },
      ...state.others.map((id) => ({ id })),
    ],
    [`GET ${S}/*/versions`]: () => ({
      items: state.versions.map(({ id, number, annotations }) => ({ id, number, annotations })),
    }),
    [`GET ${S}/*/versions/*`]: ({ match }) => {
      const found = state.versions.find(({ id }) => id === match[2]);
      if (found === undefined) throw new Refusal(404);
      return {
        ...{ id: found.id, number: found.number },
        resources: { bindings: found.bindings, script_runtime: { migration_tag: found.tag } },
      };
    },
    [`GET ${S}/*/deployments`]: () => ({ deployments: state.deployments }),
    [`GET ${S}/*/settings`]: () => ({ ...state.logs, bindings: latest().bindings }),
    "GET /accounts/*/storage/kv/namespaces": () => state.kv.map((id) => ({ id })),
    "GET /accounts/*/queues": () => state.queues,
    "GET /accounts/*/r2/buckets": () => ({ buckets: state.buckets }),
    "GET /accounts/*/d1/database": () => state.databases,
    [`POST ${S}/*/versions`]: ({ raw, query }) => {
      const body = Buffer.from(raw as Uint8Array).toString();
      const json = /name="metadata"\r\nContent-Type: application\/json\r\n\r\n(.*)\r\n/.exec(body);
      const metadata = JSON.parse(json?.[1] ?? "") as Pick<Version, "annotations" | "bindings">;
      const secrets = latest().bindings.filter(({ type }) => type === "secret_text");
      const filled = metadata.bindings.map((one) => {
        if (one.type !== "inherit") return one;
        const found = secrets.find(({ name }) => name === one.name);
        if (found === undefined && query.get("bindings_inherit") === "strict")
          throw new Refusal(400);
        return { type: "secret_text", name: one.name };
      });
      const number = state.versions.length + 1;
      const id = uuid(number);
      const { annotations } = metadata;
      state.versions.push({ id, number, annotations, bindings: filled, tag: null, body });
      return { id, number };
    },
    [`POST ${S}/*/deployments`]: ({ body }) => {
      const { versions: shares } = body as { versions: (typeof deployments)[number]["versions"] };
      if (shares.some((share) => !state.versions.some(({ id }) => id === share.version_id))) {
        throw new Refusal(400);
      }
      const at = `2026-01-01T00:00:${String(state.deployments.length).padStart(2, "0")}Z`;
      state.deployments.push({ created_on: at, versions: shares });
      return { id: uuid(500) };
    },
    [`PATCH ${S}/*/settings`]: ({ raw }) => {
      const body = Buffer.from(raw as Uint8Array).toString();
      state.logs = JSON.parse(/\r\n\r\n(\{.*\})\r\n/.exec(body)?.[1] ?? "") as typeof state.logs;
      return {};
    },
  });

  const files = new Map<string, Uint8Array>();
  const store = {
    get: (digest: string) => files.get(digest) ?? new Uint8Array(),
    put: (bytes: Uint8Array) => {
      const digest = sha256(bytes);
      files.set(digest, bytes);
      return digest;
    },
  };
  const health = options.health ?? (() => Promise.resolve("healthy" as const));
  const environment: ResourceRef["environment"] = options.environment ?? "development";
  const w = setup(workerKinds({ store, health }), cloud, { environment });
  const at = { environment };
  w.directory
    .add("atlas", { ...worker, ...at }, "script_name", "api-dev")
    .add("atlas", { ...versionRef("api-v1"), ...at }, "version_id", uuid(1), { ...worker, ...at })
    .add("atlas", { ...versionRef("elsewhere"), ...at }, "version_id", uuid(77), {
      ...worker,
      ...at,
    })
    .add(
      "atlas",
      fixtureRef({ kind: "kv_namespace", alias: "cache", ...at }),
      "namespace_id",
      KV_ID,
    )
    .add(
      "atlas",
      fixtureRef({ kind: "r2_bucket", alias: "captures", ...at }),
      "bucket_name",
      "captures",
    )
    .add(
      "atlas",
      fixtureRef({ kind: "d1_database", alias: "main-db", ...at }),
      "database_id",
      uuid(900),
    )
    .add("atlas", fixtureRef({ kind: "queue", alias: "jobs", ...at }), "queue_id", "queue-1");
  // The executor reads modules from the same store.
  for (const method of ["get"] as const) w.artifacts[method] = store[method];

  const commands: BuildCommand[] = [];
  const output = {
    exitCode: 0,
    files: [
      { name: "index.js", bytes: Buffer.from("export default {};") },
      { name: "index.js.map", bytes: Buffer.from("{}") },
    ],
  };
  /** Text is taken as the file itself. */
  const build = (config: unknown = CONFIG, more: { env?: string | null; lock?: string } = {}) =>
    buildRelease(
      w.context(),
      {
        ...{
          scopeAlias: "main",
          configText: typeof config === "string" ? config : JSON.stringify(config),
        },
        ...{ lock: more.lock ?? LOCK, commit: COMMIT },
        wranglerEnv: more.env === undefined ? "dev" : more.env,
      },
      {
        store,
        directory: w.directory,
        runner: {
          run: (command) => {
            commands.push(command);
            return Promise.resolve(output);
          },
        },
      },
    );
  const target = { ...worker, ...at };
  const deploy = async (trafficPercent: number, config: unknown = CONFIG) => {
    const { releaseRef } = await build(config);
    return w.plan("worker.deploy", target, { releaseRef, trafficPercent });
  };
  const live = () =>
    (state.deployments.at(-1)?.versions ?? []).map(({ version_id: id, percentage }) => [
      state.versions.find((one) => one.id === id)?.number,
      percentage,
    ]);
  return { ...w, uploadMore, state, files, store, commands, output, build, deploy, live, target };
}
export { fixtureContext };
