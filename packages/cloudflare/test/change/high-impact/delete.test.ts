import assert from "node:assert/strict";
import { test } from "node:test";
import { type Sha256 } from "@generatedart/contracts";
import { ConnectorError, type ErrorCode, type ResourceRef } from "@generatedart/cloudflare";
import { CREDENTIAL_CANARY, fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import {
  confirmation,
  deletionKinds,
  isUnused,
  type Backup,
  type Retirement,
} from "@generatedart/cloudflare/change/high-impact";
import {
  ChangePlanner,
  PlanExecutor,
  type StoredPlan,
} from "@generatedart/cloudflare/change/planner";
import { ACCOUNT_ID, FixtureCloud, Refusal, setup, ZONE_ID, zoneRef } from "../support/cloud.ts";
import { matchBaseline } from "../../core/fixtures/baseline.ts";
import { tally } from "../support/baseline.ts";

const DAY = 86_400_000;
const D1_ID = "11111111-2222-4333-8444-555555555555";
const KV_ID = "a".repeat(32);
const QUEUE_ID = "b".repeat(32);
const A = `/accounts/${ACCOUNT_ID}`;

const worker = fixtureRef({ alias: "old-api" });
const other = fixtureRef({ alias: "site" });
const database = fixtureRef({ kind: "d1_database", alias: "catalogue" });
const namespace = fixtureRef({ kind: "kv_namespace", alias: "cache" });
const bucket = fixtureRef({ kind: "r2_bucket", alias: "media" });
const queue = fixtureRef({ kind: "queue", alias: "jobs" });

const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);

/** An account in which nothing uses anything, and records that are good enough. */
function world() {
  const state = {
    scripts: [
      { id: "old-api", modified_on: "2025-12-01T00:00:00Z" },
      { id: "site", modified_on: "2025-12-01T00:00:00Z" },
    ],
    bindings: [] as object[],
    settings: {} as object,
    pages: [] as object[],
    zones: [{ id: ZONE_ID }],
    routes: [] as object[],
    domains: [] as object[],
    schedules: [] as object[],
    secrets: [] as { name: string; type: string }[],
    databases: [{ uuid: D1_ID, name: "ga-catalogue" }],
    size: 4096 as unknown,
    namespaces: [{ id: KV_ID, title: "ga-cache" }],
    buckets: [{ name: "ga-media", creation_date: "2025-01-01T00:00:00Z" }],
    isPublic: false,
    customDomains: [] as object[],
    objects: 0,
    queues: [
      {
        ...{ queue_id: QUEUE_ID, queue_name: "ga-jobs", modified_on: "2025-12-01T00:00:00Z" },
        ...{ consumers: [], producers: [], consumers_total_count: 0, producers_total_count: 0 },
      },
    ] as {
      queue_id: string;
      [key: string]: unknown;
    }[],
    backlog: 0 as unknown,
  };
  const cloud = new FixtureCloud({
    [`GET ${A}/workers/scripts`]: () => state.scripts,
    [`GET ${A}/workers/scripts/*/settings`]: () => ({
      bindings: state.bindings,
      ...state.settings,
    }),
    [`GET ${A}/workers/scripts/*/schedules`]: () => ({ schedules: state.schedules }),
    [`GET ${A}/workers/scripts/*/secrets`]: () => state.secrets,
    [`DELETE ${A}/workers/scripts/*`]: ({ match }) => {
      state.scripts = state.scripts.filter(({ id }) => id !== match[0]);
      return null;
    },
    [`GET ${A}/pages/projects`]: () => state.pages,
    "GET /zones": () => state.zones,
    [`GET /zones/${ZONE_ID}/workers/routes`]: () => state.routes,
    [`GET ${A}/workers/domains`]: () => state.domains,
    [`GET ${A}/d1/database`]: () => state.databases,
    [`GET ${A}/d1/database/*`]: () => ({
      ...{ created_at: "2025-01-01T00:00:00Z", file_size: state.size },
    }),
    [`DELETE ${A}/d1/database/*`]: () => {
      state.databases = [];
      return null;
    },
    [`GET ${A}/storage/kv/namespaces`]: () => state.namespaces,
    [`DELETE ${A}/storage/kv/namespaces/*`]: () => {
      state.namespaces = [];
      return {};
    },
    [`GET ${A}/r2/buckets`]: () => ({ buckets: state.buckets }),
    [`GET ${A}/r2/buckets/*/domains/managed`]: () => ({ enabled: state.isPublic }),
    [`GET ${A}/r2/buckets/*/domains/custom`]: () => ({ domains: state.customDomains }),
    [`DELETE ${A}/r2/buckets/*`]: () => {
      if (state.objects > 0) throw new Refusal(409);
      state.buckets = [];
      return {};
    },
    [`GET ${A}/queues`]: () => state.queues,
    [`GET ${A}/queues/*/metrics`]: () => ({ backlog_count: state.backlog, backlog_bytes: 0 }),
    [`DELETE ${A}/queues/*`]: () => {
      state.queues = [];
      return {};
    },
  });

  const retirements = new Map<string, unknown>();
  const backups = new Map<string, unknown>();
  let now = () => 0;
  const kinds = deletionKinds({
    store: {
      retirement: (ref) => Promise.resolve((retirements.get(ref) ?? null) as Retirement | null),
      backup: (ref) => Promise.resolve((backups.get(ref) ?? null) as Backup | null),
    },
    ...{ now: () => now(), zones: [zoneRef] },
  });
  const env = setup(kinds, cloud);
  now = () => env.clock.now();
  env.directory
    .add("atlas", worker, "script_name", "old-api")
    .add("atlas", other, "script_name", "site")
    .add("atlas", database, "database_id", D1_ID)
    .add("atlas", namespace, "namespace_id", KV_ID)
    .add("atlas", bucket, "bucket_name", "ga-media")
    .add("atlas", queue, "queue_id", QUEUE_ID);
  const at = (days: number) => new Date(env.clock.now() + days * DAY).toISOString();

  /** Records an owner would have made for the state as it is now. */
  const prepare = async (
    kind: string,
    target: ResourceRef,
    fields: { retirement?: object; backup?: object } = {},
  ) => {
    const { state: seen, baselineRef } = await env.clock.drive(
      env.planner.baseline(env.context(), kind, target),
    );
    retirements.set("ret_0001", {
      ...{ resource: target, retiredAt: at(-8), baselineRef: baselineRef as Sha256 },
      ...fields.retirement,
    });
    backups.set("bak_0001", {
      ...{ resource: target, takenAt: at(-2), restoredAt: at(-1), isSame: true },
      ...{ covers: ["code", "configuration", "data"], keptUntil: at(60), ...fields.backup },
    });
    return seen;
  };
  const spec = (target: ResourceRef) => ({
    ...{ confirm: confirmation(target), retirementRef: "ret_0001", backupRef: "bak_0001" },
  });
  const propose = (kind: string, target: ResourceRef, fields = {}) =>
    env.plan(kind, target, { ...spec(target), ...fields });
  return { ...env, state, prepare, propose, spec, at, retirements, backups };
}

const ALL = [
  ["worker.delete", worker, "workers/scripts/old-api"],
  ["d1.delete", database, `d1/database/${D1_ID}`],
  ["kv.delete", namespace, `storage/kv/namespaces/${KV_ID}`],
  ["r2.delete", bucket, "r2/buckets/ga-media"],
  ["queue.delete", queue, `queues/${QUEUE_ID}`],
] as const;

void test("a retired resource with a proven backup is deleted once, after approval", async () => {
  for (const [kind, target, path] of ALL) {
    const env = world();
    assert.equal(isUnused(await env.prepare(kind, target)), true, kind);
    const stored = await env.propose(kind, target);
    const [step] = stored.plan.steps;
    assert.equal(stored.plan.risk, "DESTRUCTIVE");
    assert.equal(step?.recoverability, "irreversible");
    assert.equal(step.recovery, null);
    assert.ok(stored.plan.recoveryLimits.length > 0);
    assert.equal(stored.plan.evidenceClass, "synthetic");
    assert.deepEqual(env.cloud.changes, []);

    const receipt = await env.run(stored);
    assert.equal(receipt.status, "succeeded", kind);
    assert.deepEqual(env.cloud.commits, [`DELETE ${A}/${path}`]);
    assert.equal(
      new URL(env.cloud.requests.find((r) => r.method === "DELETE")?.url ?? "").search,
      "",
    );
    await assert.rejects(env.recover(stored.ref), code("conflict", /cannot be undone/));
    // The same plan and approval again.
    const { executor, context, clock } = env;
    await assert.rejects(
      clock.drive(
        executor.execute(context(), { planRef: stored.ref, approvalRef: `apr_${stored.ref}` }),
      ),
      code("conflict", /already tried/),
    );
    assert.equal(env.cloud.commits.length, 1);
  }
});

void test("weak evidence of any kind makes it ineligible, and nothing is sent", async () => {
  const cases: readonly [string, Parameters<ReturnType<typeof world>["prepare"]>[2], RegExp][] = [
    ["retired yesterday", { retirement: { retiredAt: "2025-12-31T00:00:00.000Z" } }, /7 days/],
    ["a date that is none", { retirement: { retiredAt: "2025-99-31T00:00:00.000Z" } }, /7 days/],
    ["changed since", { retirement: { baselineRef: `sha256:${"0".repeat(64)}` } }, /it changed/],
    ["another resource", { retirement: { resource: namespace } }, /no record/],
    ["another project's shape", { retirement: { project: "x" } }, /no record/],
    ["expired backup", { backup: { takenAt: "2025-12-01T00:00:00.000Z" } }, /older than/],
    ["backup from tomorrow", { backup: { takenAt: "2026-01-02T00:00:00.000Z" } }, /older than/],
    ["never restored", { backup: { restoredAt: null } }, /can be restored/],
    ["restored to something else", { backup: { isSame: false } }, /can be restored/],
    ["restored before", { backup: { restoredAt: "2025-12-02T00:00:00.000Z" } }, /can be restored/],
    [
      "restored tomorrow",
      { backup: { restoredAt: "2026-01-02T00:00:00.000Z" } },
      /can be restored/,
    ],
    ["not kept", { backup: { keptUntil: "2026-01-20T00:00:00.000Z" } }, /30 days/],
    ["no retention", { backup: { keptUntil: undefined } }, /no backup/],
    ["other backup", { backup: { resource: { ...database, alias: "else" } } }, /no backup/],
    [
      "other environment",
      { backup: { resource: { ...database, environment: "preview" } } },
      /no b/,
    ],
    ["holds too little", { backup: { covers: ["configuration"] } }, /lacks data/],
  ];
  for (const [name, fields, reason] of cases) {
    const env = world();
    await env.prepare("d1.delete", database, fields);
    await assert.rejects(env.propose("d1.delete", database), code("conflict", reason), name);
    assert.deepEqual(env.cloud.changes, [], name);
  }
  const early = world();
  await early.prepare("d1.delete", database, {
    ...{ retirement: { retiredAt: early.at(-8) } },
    backup: { takenAt: early.at(-8.5), restoredAt: early.at(-1) },
  });
  await assert.rejects(early.propose("d1.delete", database), code("conflict", /before it was/));

  const env = world();
  await env.prepare("d1.delete", database);
  await assert.rejects(
    env.propose("d1.delete", database, { backupRef: "bak_other" }),
    code("conflict", /no backup/),
  );
  env.retirements.clear();
  await assert.rejects(env.propose("d1.delete", database), code("conflict", /no record/));
});

void test("whatever may still use it stops the deletion", async () => {
  type State = ReturnType<typeof world>["state"];
  const id = "c".repeat(32);
  const cases: readonly [string, string, ResourceRef, (state: State) => void][] = [
    ["a D1 binding", "d1.delete", database, (s) => (s.bindings = [{ type: "d1", id: D1_ID }])],
    ["a KV binding", "kv.delete", namespace, (s) => (s.bindings = [{ namespace_id: KV_ID }])],
    ["an R2 binding", "r2.delete", bucket, (s) => (s.bindings = [{ bucket_name: "ga-media" }])],
    ["a queue binding", "queue.delete", queue, (s) => (s.bindings = [{ queue_name: "ga-jobs" }])],
    ["a service binding", "worker.delete", worker, (s) => (s.bindings = [{ service: "old-api" }])],
    [
      "a Worker that sends its logs there",
      ...(["worker.delete", worker] as const),
      (s) => (s.settings = { tail_consumers: [{ service: "old-api" }] }),
    ],
    [
      "a Worker outside the grant",
      ...(["d1.delete", database] as const),
      (s) => s.scripts.push({ id: "foreign", modified_on: "" }),
    ],
    [
      "a Pages project",
      ...(["kv.delete", namespace] as const),
      (s) =>
        (s.pages = [
          { deployment_configs: { production: { kv_namespaces: { X: { namespace_id: KV_ID } } } } },
        ]),
    ],
    [
      "a Pages project that does not say",
      ...(["kv.delete", namespace] as const),
      (s) => (s.pages = [{ name: "site" }]),
    ],
    ["a route", "worker.delete", worker, (s) => (s.routes = [{ script: "old-api" }])],
    ["a zone outside the grant", "worker.delete", worker, (s) => s.zones.push({ id })],
    ["a domain", "worker.delete", worker, (s) => (s.domains = [{ service: "old-api" }])],
    ["a timer", "worker.delete", worker, (s) => (s.schedules = [{ cron: "* * * * *" }])],
    [
      "a queue it reads",
      ...(["worker.delete", worker] as const),
      (s) =>
        (s.queues = [
          { queue_id: id, producers: [], consumers: [{ type: "worker", script_name: "old-api" }] },
        ]),
    ],
    [
      "a queue it writes",
      ...(["worker.delete", worker] as const),
      (s) =>
        (s.queues = [
          { queue_id: id, consumers: [], producers: [{ type: "worker", script: "old-api" }] },
        ]),
    ],
    ["public access", "r2.delete", bucket, (s) => (s.isPublic = true)],
    [
      "a custom domain",
      ...(["r2.delete", bucket] as const),
      (s) =>
        (s.customDomains = [
          { domain: "old.example.com", enabled: false },
          { domain: "media.example.com", enabled: true },
        ]),
    ],
    [
      "bucket events",
      ...(["r2.delete", bucket] as const),
      (s) =>
        (s.queues = [
          {
            ...{ queue_id: id, consumers: [] },
            producers: [{ type: "r2_bucket", bucket_name: "ga-media" }],
          },
        ]),
    ],
    [
      "a consumer",
      ...(["queue.delete", queue] as const),
      (s) =>
        (s.queues = s.queues.map((q) => ({
          ...{ ...q, consumers: [{ type: "http_pull" }], consumers_total_count: 1 },
        }))),
    ],
    [
      "a dead letter queue",
      ...(["queue.delete", queue] as const),
      (s) =>
        s.queues.push({
          ...{ queue_id: id, queue_name: "x", producers: [] },
          consumers: [{ type: "worker", script_name: "site", dead_letter_queue: "ga-jobs" }],
        }),
    ],
  ];
  for (const [name, kind, target, use] of cases) {
    const env = world();
    use(env.state);
    assert.equal(isUnused(await env.prepare(kind, target)), false, name);
    await assert.rejects(
      env.propose(kind, target),
      code("conflict", /[12] other things may still use it/),
      name,
    );
    assert.deepEqual(env.cloud.changes, [], name);
  }
});

void test("what the provider leaves out is not read as unused or unchanged", async () => {
  type State = ReturnType<typeof world>["state"];
  const without = (key: string) => (s: State) => {
    s.queues = s.queues.map((q) => ({ ...q, [key]: undefined }));
  };
  const with_ = (fields: object) => (s: State) => {
    s.queues = s.queues.map((q) => ({ ...q, ...fields }));
  };
  const cases: readonly [string, string, ResourceRef, (state: State) => void][] = [
    [
      "only the counts of a queue",
      ...(["queue.delete", queue] as const),
      with_({
        ...{ consumers: undefined, producers: undefined },
        ...{ consumers_total_count: 2, producers_total_count: 1 },
      }),
    ],
    ["a cut list", "queue.delete", queue, with_({ consumers_total_count: 3 })],
    [
      "neither list nor count",
      "queue.delete",
      queue,
      with_({ producers: undefined, producers_total_count: undefined }),
    ],
    ["when a queue changed", "queue.delete", queue, without("modified_on")],
    [
      "the ID of a queue",
      "worker.delete",
      worker,
      with_({
        queue_id: "",
        consumers: [{ type: "worker", script_name: "old-api" }],
        consumers_total_count: 1,
      }),
    ],
    [
      "the Worker of a consumer",
      "worker.delete",
      worker,
      with_({ consumers: [{ type: "worker" }], consumers_total_count: 1 }),
    ],
    [
      "the bucket of a producer",
      "r2.delete",
      bucket,
      with_({ producers: [{ type: "r2_bucket" }], producers_total_count: 1 }),
    ],
    ["bindings", "d1.delete", database, (s) => (s.bindings = undefined as never)],
    [
      "when a Worker changed",
      ...(["worker.delete", worker] as const),
      (s) => (s.scripts = [{ id: "old-api" } as never]),
    ],
    ["the name of a Worker", "d1.delete", database, (s) => s.scripts.push({} as never)],
    ["the Worker of a domain", "worker.delete", worker, (s) => (s.domains = [{ hostname: "x" }])],
    ["the name of a secret", "worker.delete", worker, (s) => s.secrets.push({} as never)],
    ["custom domains", "r2.delete", bucket, (s) => (s.customDomains = undefined as never)],
    [
      "when a bucket was made",
      ...(["r2.delete", bucket] as const),
      (s) => (s.buckets = [{ name: "ga-media" } as never]),
    ],
  ];
  for (const [name, kind, target, change] of cases) {
    const env = world();
    change(env.state);
    await assert.rejects(env.prepare(kind, target), code("malformed_response"), name);
  }
  // A count of nothing is an answer.
  const env = world();
  with_({ consumers: undefined, producers: undefined })(env.state);
  assert.equal(isUnused(await env.prepare("queue.delete", queue)), true);
});

void test("records that are withdrawn after the plan stop the deletion", async () => {
  type World = ReturnType<typeof world>;
  const cases: readonly [string, (env: World) => void][] = [
    ["no backup", ({ backups }) => backups.clear()],
    ["no retirement", ({ retirements }) => retirements.clear()],
    [
      "a backup found to differ",
      ({ backups }) =>
        backups.set("bak_0001", { ...(backups.get("bak_0001") as Backup), isSame: false }),
    ],
    [
      "a store that fails",
      ({ backups }) =>
        (backups.get = () => {
          throw new Error("canary");
        }),
    ],
  ];
  for (const [name, withdraw] of cases) {
    const early = world();
    await early.prepare("d1.delete", database);
    const stored = await early.propose("d1.delete", database);
    withdraw(early);
    await assert.rejects(early.run(stored), code("conflict", /not eligible/), name);
    assert.deepEqual(early.cloud.changes, [], name);

    // Between the use of the approval and the request.
    const late = world();
    await late.prepare("d1.delete", database);
    const second = await late.propose("d1.delete", database);
    const consume = late.approvals.consume.bind(late.approvals);
    late.approvals.consume = (...args) => {
      withdraw(late);
      return consume(...args);
    };
    const receipt = await late.run(second);
    assert.equal(receipt.status, "failed", name);
    assert.match(receipt.reason ?? "", /not eligible/, name);
    assert.deepEqual(late.cloud.changes, [], name);
  }
});

void test("a backup must hold every secret of a Worker and the messages of a queue", async () => {
  const env = world();
  env.state.secrets = [
    { name: "API_KEY", type: "secret_text" },
    { name: "TOKEN", type: "secret_text" },
  ];
  await env.prepare("worker.delete", worker, {
    backup: { covers: ["code", "configuration", "secret:TOKEN"] },
  });
  await assert.rejects(env.propose("worker.delete", worker), code("conflict", /secret:API_KEY$/));

  const full = world();
  full.state.backlog = 3;
  await full.prepare("queue.delete", queue, { backup: { covers: ["configuration"] } });
  await assert.rejects(full.propose("queue.delete", queue), code("conflict", /lacks data/));

  // Unknown is not zero.
  for (const [kind, target, key] of [
    ["queue.delete", queue, "backlog"],
    ["d1.delete", database, "size"],
  ] as const) {
    const blind = world();
    blind.state[key] = null;
    await assert.rejects(blind.prepare(kind, target), code("malformed_response"));
  }
});

void test("the wrong words, a wildcard or another project end the request at once", async () => {
  const env = world();
  await env.prepare("d1.delete", database);
  const before = env.cloud.requests.length;
  for (const confirm of ["", "yes", confirmation(namespace), "delete *"]) {
    await assert.rejects(
      env.ask("d1.delete", database, { ...env.spec(database), confirm }),
      code("invalid_request", /confirmation/),
    );
  }
  assert.equal(env.cloud.requests.length, before);
  const sent = env.cloud.requests.length;
  const ask = (target: unknown, desiredSpec: object, fields = {}) =>
    env.clock.drive(
      env.planner.plan(env.context(fields), {
        ...{ changeKind: "d1.delete", target: target as ResourceRef, baselineRef: null },
        ...{ desiredSpec: { ...env.spec(database), ...desiredSpec }, findingRef: null },
      }),
    );
  await assert.rejects(ask({ ...database, alias: "*" }, {}), code("invalid_request"));
  await assert.rejects(
    ask({ ...database, kind: "account", alias: "main" }, {}),
    code("invalid_request"),
  );
  await assert.rejects(ask(database, { force: true }), code("invalid_request"));
  await assert.rejects(ask(database, { backupRef: null }), code("invalid_request"));
  await assert.rejects(ask({ ...database, environment: "preview" }, {}), code("policy_denied"));
  await assert.rejects(ask(database, {}, { projectKey: "borealis" }), ConnectorError);
  env.authorizer.rule = () => false;
  await assert.rejects(ask(database, {}), code("policy_denied"));
  assert.equal(env.cloud.requests.length, sent);
});

void test("a deletion needs its own approval, used once, for exactly this plan", async () => {
  const env = world();
  await env.prepare("d1.delete", database);
  const stored = await env.propose("d1.delete", database);
  const execute = (planRef: string, approvalRef: string) =>
    env.clock.drive(env.executor.execute(env.context(), { planRef, approvalRef }));
  await assert.rejects(execute(stored.ref, "apr_none"), ConnectorError);

  // Approved for another plan.
  const second = await env.propose("d1.delete", database);
  assert.notEqual(second.ref, stored.ref);
  const { approvalRef } = env.approve(second);
  await assert.rejects(execute(stored.ref, approvalRef), ConnectorError);
  assert.deepEqual(env.cloud.changes, []);
  assert.equal((await execute(second.ref, approvalRef)).status, "succeeded");
  await assert.rejects(execute(stored.ref, approvalRef), ConnectorError);
  assert.equal(env.cloud.changes.length, 1);
});

void test("something that starts to use it after the approval stops the deletion", async () => {
  const env = world();
  await env.prepare("d1.delete", database);
  const stored = await env.propose("d1.delete", database);
  env.state.bindings = [{ type: "d1", id: D1_ID }];
  await assert.rejects(env.run(stored), code("stale_state"));
  assert.deepEqual(env.cloud.changes, []);

  const late = world();
  await late.prepare("d1.delete", database);
  const old = await late.propose("d1.delete", database);
  await late.clock.drive(new Promise<void>((done) => late.clock.after(61 * 60 * 1000, done)));
  await assert.rejects(late.run(old), code("approval_invalid", /expired/));
  assert.deepEqual(late.cloud.changes, []);
});

void test("an interrupted deletion is settled by looking and never sent twice", async () => {
  const gone = world();
  await gone.prepare("d1.delete", database);
  gone.cloud.faults.push({ on: "DELETE", kind: "lost_after" });
  const first = await gone.run(await gone.propose("d1.delete", database));
  assert.equal(first.status, "succeeded");
  assert.equal(gone.cloud.changes.length, 1);

  const still = world();
  await still.prepare("d1.delete", database);
  const stored = await still.propose("d1.delete", database);
  still.cloud.faults.push({ on: "DELETE", kind: "lost_before" });
  const second = await still.run(stored);
  assert.ok(["unknown", "failed"].includes(second.status));
  assert.equal(still.cloud.changes.length, 1);
  assert.equal(still.state.databases.length, 1);
});

void test("the provider refuses a bucket that is not empty, and nothing changes", async () => {
  const env = world();
  env.state.objects = 5;
  await env.prepare("r2.delete", bucket);
  const receipt = await env.run(await env.propose("r2.delete", bucket));
  assert.equal(receipt.status, "failed");
  assert.equal(env.state.buckets.length, 1);
  assert.deepEqual(env.cloud.commits, []);
});

void test("an ordinary planner and executor do not know deletions", async () => {
  const env = world();
  await env.prepare("d1.delete", database);
  const stored: StoredPlan = await env.propose("d1.delete", database);
  const { client, directory, authorizer, journal, clock, approvals, artifacts, audit } = env;
  const { MANIFEST: manifest } = await import("@generatedart/cloudflare/core/operations");
  const planner = new ChangePlanner({
    ...{ kinds: [], client, directory, authorizer, manifest, journal, clock },
  });
  const ordinary = new PlanExecutor({
    ...{ planner, mutations: client, approvals, directory, journal, artifacts, audit, clock },
    manifestDigest: manifest.digest,
  });
  await assert.rejects(
    clock.drive(ordinary.execute(env.context(), env.approve(stored))),
    code("invalid_request", /unknown change kind/),
  );
  assert.deepEqual(env.cloud.changes, []);
});

void test("no plan, event or error holds a provider ID or the credential", async () => {
  for (const [kind, target] of ALL) {
    const env = world();
    await env.prepare(kind, target);
    const stored = await env.propose(kind, target);
    const receipt = await env.run(stored);
    const text = JSON.stringify([stored.plan, receipt, env.audit.events]);
    for (const secret of [ACCOUNT_ID, ZONE_ID, D1_ID, KV_ID, QUEUE_ID, CREDENTIAL_CANARY]) {
      assert.ok(!text.includes(secret), kind);
    }
  }
});

void test("requests of deletions match the pinned baseline", async (t) => {
  const cases = ALL.flatMap(([kind, target]) =>
    ([null, "lost_after", "lost_before"] as const).map((fault) => [
      `${kind} ${fault ?? "answered"}`,
      async () => {
        const w = world();
        await w.prepare(kind, target);
        const stored = await w.propose(kind, target);
        if (fault !== null) w.cloud.faults.push({ on: "DELETE ", kind: fault });
        return tally(w, stored);
      },
    ]),
  );
  const all = Object.fromEntries(cases) as Parameters<typeof matchBaseline>[2];
  await matchBaseline(t, new URL("baseline.json", import.meta.url), all);
});
