import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorError, type ErrorCode, type ResourceRef } from "@generatedart/cloudflare";
import { fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST, OperationManifest } from "@generatedart/cloudflare/core/operations";
import { storageKinds, storageName } from "@generatedart/cloudflare/change/storage";
import { ACCOUNT_ID, FixtureCloud, setup } from "../support/cloud.ts";
import { matchBaseline } from "../../core/fixtures/baseline.ts";
import { tally } from "../support/baseline.ts";

type Item = Record<string, unknown>;
const DAY = 86_400;
const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);
const hex = (n: number) => n.toString(16).padStart(32, "0");
const d1 = fixtureRef({ kind: "d1_database", alias: "catalogue" });
const r2 = fixtureRef({ kind: "r2_bucket", alias: "captures" });
const kv = fixtureRef({ kind: "kv_namespace", alias: "cache" });
const queue = fixtureRef({ kind: "queue", alias: "jobs" });
const fresh = (ref: ResourceRef): ResourceRef => ({ ...ref, alias: "fresh" });

const SETTINGS = {
  ...{ delivery_delay: 0, delivery_paused: false, message_retention_period: 4 * DAY },
};

/** The provider's schema names no permission for lifecycle rules. This pretends that it did. */
const WITH_LIFECYCLE = new OperationManifest(
  MANIFEST.list().map((entry) =>
    entry.descriptor.id.startsWith("r2.lifecycle.")
      ? {
          ...entry,
          descriptor: {
            ...entry.descriptor,
            disabledReason: null,
            permissionCandidates: ["Invented Write"],
          },
        }
      : entry,
  ),
);

/** An account with one of each, and granted aliases for all of it. */
function world(
  environment: "development" | "production" = "development",
  manifest: OperationManifest = MANIFEST,
) {
  const state = {
    d1: [{ uuid: hex(1), name: "catalogue-old" }] as Item[],
    r2: [{ name: "captures" }] as Item[],
    kv: [{ id: hex(2), title: "cache" }] as Item[],
    queues: [
      { queue_id: hex(3), queue_name: "jobs", settings: { ...SETTINGS }, consumers: [] },
      { queue_id: hex(4), queue_name: "jobs-dead", settings: { ...SETTINGS }, consumers: [] },
      { queue_id: hex(5), queue_name: "of-others", settings: { ...SETTINGS }, consumers: [] },
    ] as Item[],
    scripts: [{ id: "api", handlers: ["fetch", "queue"] }, { id: "web" }] as Item[],
    isPublic: false as unknown,
    rules: [] as Item[],
    replication: "disabled",
  };
  const A = "/accounts/*";
  const find = (id: string | undefined) =>
    state.queues.find((one) => one["queue_id"] === id) as Item & {
      consumers: Item[];
      settings: Item;
    };
  const add =
    (list: Item[], extra: () => Item) =>
    ({ body }: { body: Item }) => {
      const item = { ...body, ...extra() };
      list.push(item);
      return item;
    };
  const cloud = new FixtureCloud({
    [`GET ${A}/d1/database`]: () => state.d1,
    [`POST ${A}/d1/database`]: add(state.d1, () => ({ uuid: hex(100) })),
    [`GET ${A}/d1/database/*`]: () => ({ read_replication: { mode: state.replication } }),
    [`PATCH ${A}/d1/database/*`]: ({ body }) => {
      state.replication = (body as { read_replication: { mode: string } }).read_replication.mode;
      return {};
    },
    [`GET ${A}/r2/buckets`]: () => ({ buckets: state.r2 }),
    [`POST ${A}/r2/buckets`]: ({ body }) => {
      const { name, storageClass } = body as { name: string; storageClass: string };
      state.r2.push({ name, storage_class: storageClass });
      return {};
    },
    [`GET ${A}/r2/buckets/*/domains/managed`]: () => ({ enabled: state.isPublic, domain: "x" }),
    [`PUT ${A}/r2/buckets/*/domains/managed`]: ({ body }) => {
      state.isPublic = (body as { enabled: boolean }).enabled;
      return {};
    },
    [`GET ${A}/r2/buckets/*/lifecycle`]: () => ({ rules: state.rules }),
    [`PUT ${A}/r2/buckets/*/lifecycle`]: ({ body }) => {
      state.rules = (body as { rules: Item[] }).rules;
      return {};
    },
    [`GET ${A}/storage/kv/namespaces`]: () => state.kv,
    [`POST ${A}/storage/kv/namespaces`]: add(state.kv, () => ({ id: hex(101) })),
    [`GET ${A}/queues`]: () => state.queues,
    [`POST ${A}/queues`]: add(state.queues, () => ({ queue_id: hex(102), consumers: [] })),
    [`GET ${A}/queues/*`]: ({ match }) => find(match[1]),
    [`PATCH ${A}/queues/*`]: ({ match, body }) => {
      Object.assign(find(match[1]).settings, (body as { settings: Item }).settings);
      return {};
    },
    [`GET ${A}/queues/*/consumers`]: ({ match }) => find(match[1]).consumers,
    [`POST ${A}/queues/*/consumers`]: ({ match, body }) => {
      find(match[1]).consumers.push({ ...(body as Item), consumer_id: hex(6) });
      return {};
    },
    [`PUT ${A}/queues/*/consumers/*`]: ({ match, body }) => {
      find(match[1]).consumers = [{ ...(body as Item), consumer_id: match[2] }];
      return {};
    },
    [`GET ${A}/workers/scripts`]: () => state.scripts,
  });
  const at = (ref: ResourceRef): ResourceRef => ({ ...ref, environment });
  const registered = [d1, r2, kv, queue].map((ref) => at(fresh(ref)));
  const w = setup(storageKinds(registered), cloud, { environment, manifest });
  const worker = (alias: string) => at(fixtureRef({ kind: "worker", alias }));
  const consumer = at(fixtureRef({ kind: "queue_consumer", alias: "jobs-consumer" }));
  w.directory
    .add("atlas", at(d1), "database_id", hex(1))
    .add("atlas", at(r2), "bucket_name", "captures")
    .add("atlas", at(kv), "namespace_id", hex(2))
    .add("atlas", at(queue), "queue_id", hex(3))
    .add("atlas", at({ ...queue, alias: "dead" }), "queue_id", hex(4))
    .add("atlas", consumer, "consumer_id", hex(6), at(queue))
    .add("atlas", worker("api"), "script_name", "api")
    .add("atlas", worker("web"), "script_name", "web");
  return { ...w, state, find, at };
}

const CREATES: [string, ResourceRef, Item, "d1" | "r2" | "kv" | "queues", string][] = [
  ["d1.create", d1, { locationHint: "weur" }, "d1", "/d1/database"],
  ["r2.create", r2, { locationHint: null, storageClass: "InfrequentAccess" }, "r2", "/r2/buckets"],
  ["kv.create", kv, {}, "kv", "/storage/kv/namespaces"],
  ["queue.create", queue, { retentionSeconds: DAY }, "queues", "/queues"],
];

void test("each product is created once under the name of its alias", async () => {
  for (const [kind, ref, spec, list] of CREATES) {
    const w = world();
    const stored = await w.plan(kind, fresh(ref), spec as never);
    assert.equal(stored.plan.risk, "DEV_WRITE", kind);
    assert.equal(stored.plan.evidenceClass, "synthetic");
    assert.equal(stored.plan.impact.quota, null);
    assert.match(stored.plan.impact.notes[0] ?? "", /limit and the price are not known/);
    const count = w.state[list].length;
    assert.equal((await w.run(stored)).status, "succeeded", kind);
    assert.equal(w.state[list].length, count + 1);
    assert.ok(JSON.stringify(w.state[list].at(-1)).includes('"ga-dev-fresh"'), kind);
    // Asking again finds it.
    await assert.rejects(
      w.plan(kind, fresh(ref), spec as never),
      code("invalid_request", /already/),
      kind,
    );
    await assert.rejects(w.recover(stored.ref), code("conflict", /cannot be undone/), kind);
  }
});

void test("a lost answer to a creation is settled by looking for the name", async () => {
  for (const [kind, ref, spec, list, path] of CREATES) {
    for (const [fault, status, more] of [
      ["lost_after", "succeeded", 1],
      ["lost_before", "unknown", 0],
      ["error_after", "succeeded", 1],
    ] as const) {
      const w = world();
      const stored = await w.plan(kind, fresh(ref), spec as never);
      const count = w.state[list].length;
      const on = `POST /accounts/${ACCOUNT_ID}${path}`;
      w.cloud.faults.push({ on, kind: fault, status: 502 });
      const name = `${kind} ${fault}`;
      const receipt = await w.run(stored);
      assert.equal(receipt.status, status, name);
      assert.equal(w.state[list].length, count + more, name);
      assert.equal(w.cloud.changes.length, 1, name);
    }
  }
});

void test("a creation that could touch something else makes no plan", async () => {
  type W = ReturnType<typeof world>;
  const cases: [string, ErrorCode, RegExp, (w: W) => Promise<unknown>][] = [
    [
      "same name, other settings",
      "conflict",
      /other settings/,
      (w) => (
        w.state.r2.push({ name: "ga-dev-fresh", storage_class: "Standard" }),
        w.plan("r2.create", fresh(r2), { locationHint: null, storageClass: "InfrequentAccess" })
      ),
    ],
    [
      "same name twice",
      "conflict",
      /ambiguous/,
      (w) => (
        w.state.kv.push({ id: "a", title: "ga-dev-fresh" }, { id: "b", title: "ga-dev-fresh" }),
        w.plan("kv.create", fresh(kv), {})
      ),
    ],
    [
      "name in capitals",
      "conflict",
      /ambiguous/,
      (w) => (
        w.state.kv.push({ id: "a", title: "GA-dev-fresh" }),
        w.plan("kv.create", fresh(kv), {})
      ),
    ],
    [
      "alias of another resource",
      "conflict",
      /another name/,
      (w) => (
        w.state.kv.push({ id: hex(9), title: "legacy" }),
        w.directory.add("atlas", fresh(kv), "namespace_id", hex(9)),
        w.plan("kv.create", fresh(kv), {})
      ),
    ],
    [
      "not registered",
      "policy_denied",
      /not registered/,
      (w) => w.plan("kv.create", { ...kv, alias: "other" }, {}),
    ],
    [
      "alias that fits no name",
      "invalid_request",
      /names/,
      (w) => w.plan("kv.create", { ...kv, alias: "a".repeat(60) }, {}),
    ],
  ];
  for (const [name, expected, reason, run] of cases) {
    const w = world();
    await assert.rejects(run(w), code(expected, reason), name);
    assert.deepEqual(w.cloud.changes, [], name);
  }
  const production = world("production");
  await assert.rejects(
    production.plan("kv.create", production.at(fresh(kv)), {}),
    code("policy_denied", /not registered/),
  );
  assert.equal(storageName({ ...kv, environment: "preview" }), "ga-preview-cache");
});

void test("another account and data in a request are refused without any request", async () => {
  const w = world();
  await assert.rejects(
    w.plan("kv.create", { ...fresh(kv), scopeAlias: "elsewhere" }, {}),
    code("policy_denied"),
  );
  assert.deepEqual(w.cloud.requests, []);
  for (const [kind, ref, spec] of [
    ["kv.create", fresh(kv), { key: "a", value: "b" }],
    ["d1.create", fresh(d1), { locationHint: null, sql: "SELECT 1" }],
    ["d1.create", fresh(d1), { locationHint: "moon" }],
    ["queue.create", fresh(queue), { retentionSeconds: 15 * DAY }],
  ] as const) {
    const intent = {
      ...{ changeKind: kind, target: ref, desiredSpec: spec, baselineRef: null, findingRef: null },
    };
    await assert.rejects(w.planner.plan(w.context(), intent), code("invalid_request"));
    assert.deepEqual(w.cloud.requests, []);
  }
});

const CONSUMER = {
  ...{ worker: "api", batchSize: 20, maxWaitMs: 1000, maxRetries: 5, retryDelay: 10 },
  ...{ maxConcurrency: 4, deadLetter: "dead" },
};

void test("a consumer is connected, changed and restored", async () => {
  const w = world();
  const connect = await w.plan("queue.consumer", queue, CONSUMER);
  assert.equal(connect.plan.risk, "DEV_WRITE");
  assert.ok(!JSON.stringify(connect.plan).includes("jobs-dead"));
  assert.equal((await w.run(connect)).status, "succeeded");
  const settings = {
    ...{ batch_size: 20, max_wait_time_ms: 1000, max_retries: 5, retry_delay: 10 },
    max_concurrency: 4,
  };
  const connected = {
    ...{ type: "worker", script_name: "api", dead_letter_queue: "jobs-dead", settings },
    consumer_id: hex(6),
  };
  assert.deepEqual(w.find(hex(3)).consumers, [connected]);
  await assert.rejects(w.plan("queue.consumer", queue, CONSUMER), code("invalid_request"));

  const spec = { ...CONSUMER, maxConcurrency: null, deadLetter: null, batchSize: 1 };
  const change = await w.plan("queue.consumer", queue, spec);
  assert.equal(change.plan.risk, "HIGH");
  assert.deepEqual(change.plan.impact.notes, ["a message is discarded after 5 retries"]);
  assert.equal((await w.run(change)).status, "succeeded");
  const now = w.find(hex(3)).consumers[0] as { settings: Item };
  assert.ok(!("dead_letter_queue" in now) && !("max_concurrency" in now.settings));
  assert.equal((await w.run(await w.recover(change.ref))).status, "succeeded");
  assert.deepEqual(w.find(hex(3)).consumers, [connected]);
  // Undoing the addition of a dead letter queue loses messages again.
  assert.equal((await w.run(await w.plan("queue.consumer", queue, spec))).status, "succeeded");
  const safer = await w.plan("queue.consumer", queue, CONSUMER);
  assert.equal(safer.plan.risk, "DEV_WRITE");
  assert.equal((await w.run(safer)).status, "succeeded");
  const back = await w.recover(safer.ref);
  assert.equal(back.plan.risk, "HIGH");
  assert.deepEqual(back.plan.impact.notes, ["a message is discarded after 5 retries"]);
});

void test("a consumer that would lose or misroute messages is refused", async () => {
  type W = ReturnType<typeof world>;
  const connect = (w: W, id: number, more: Item) =>
    w
      .find(hex(id))
      .consumers.push({ type: "worker", script_name: "api", consumer_id: hex(6), ...more });
  const cases: [string, ErrorCode, RegExp, (w: W) => unknown, Item][] = [
    [
      "no queue handler",
      "conflict",
      /handler/,
      (w) => (w.state.scripts = [{ id: "api", handlers: ["fetch"] }]),
      {},
    ],
    ["no Worker", "conflict", /Worker/, (w) => (w.state.scripts = []), {}],

    [
      "dead letters in a circle",
      "conflict",
      /circle/,
      (w) => connect(w, 4, { dead_letter_queue: "jobs" }),
      {},
    ],

    [
      "another Worker reads it",
      "conflict",
      /another consumer/,
      (w) => connect(w, 3, { script_name: "web" }),
      {},
    ],
    [
      "something else pulls",
      "conflict",
      /another consumer/,
      (w) => connect(w, 3, { type: "http_pull" }),
      {},
    ],
    [
      "unknown present dead letters",
      "conflict",
      /cannot describe/,
      (w) => connect(w, 3, { dead_letter_queue: "of-others" }),
      {},
    ],
    [
      "consumer not granted",
      "policy_denied",
      /consumer/,
      (w) => connect(w, 3, { consumer_id: hex(7) }),
      {},
    ],
    [
      "settings that could not be restored",
      "conflict",
      /settings/,
      (w) => connect(w, 3, { settings: { batch_size: 5, new_setting: 1 } }),
      {},
    ],
    [
      "two consumers",
      "conflict",
      /more than one/,
      (w) => (connect(w, 3, {}), connect(w, 3, {})),
      {},
    ],
    ["too large a batch", "invalid_request", /./, () => null, { batchSize: 101 }],
    ["too many at once", "invalid_request", /./, () => null, { maxConcurrency: 251 }],
    ["too many retries", "invalid_request", /./, () => null, { maxRetries: 101 }],
  ];
  for (const [name, expected, reason, prepare, change] of cases) {
    const w = world();
    prepare(w);
    await assert.rejects(
      w.plan("queue.consumer", queue, { ...CONSUMER, ...change }),
      code(expected, reason),
      name,
    );
    assert.deepEqual(w.cloud.changes, [], name);
  }
  // Dead letters of the dead letter queue may leave what this grant knows.
  const w = world();
  connect(w, 4, { dead_letter_queue: "of-others" });
  w.state.scripts = [{ id: "api" }];
  const stored = await w.plan("queue.consumer", queue, CONSUMER);
  assert.match(stored.plan.impact.notes[0] ?? "", /not known whether/);
});

void test("a request that cannot be right is refused before any request", async () => {
  const cases: [string, ErrorCode, RegExp, ResourceRef, Item][] = [
    ["kv.create", "policy_denied", /not registered/, { ...kv, alias: "other" }, {}],
    ["kv.create", "invalid_request", /names/, { ...kv, alias: "a".repeat(60) }, {}],
    ["queue.consumer", "policy_denied", /Worker/, queue, { ...CONSUMER, worker: "other" }],
    ["queue.consumer", "policy_denied", /dead letter/, queue, { ...CONSUMER, deadLetter: "none" }],
    ["queue.consumer", "conflict", /circle/, queue, { ...CONSUMER, deadLetter: "jobs" }],
  ];
  for (const [kind, expected, reason, target, spec] of cases) {
    const w = world();
    await assert.rejects(w.ask(kind, target, spec as never), code(expected, reason), kind);
    assert.deepEqual(w.cloud.requests, [], kind);
  }
  // Nor does anybody learn whether the name is taken.
  const w = world();
  const other = { ...kv, alias: "other" };
  await assert.rejects(
    w.clock.drive(w.planner.baseline(w.context(), "kv.create", other)),
    code("policy_denied", /not registered/),
  );
  assert.deepEqual(w.cloud.requests, []);
  // Production is refused even if somebody registers a resource of it.
  const production = world("production");
  await assert.rejects(
    production.ask("kv.create", production.at(fresh(kv)), {}),
    code("policy_denied", /not registered/),
  );
  assert.deepEqual(production.cloud.requests, []);
});

void test("what a consumer needs must still be there when it is sent", async () => {
  type W = ReturnType<typeof world>;
  const consumer = (w: W, id: number, more: Item = {}) =>
    w
      .find(hex(id))
      .consumers.push({ type: "worker", script_name: "api", consumer_id: hex(6), ...more });
  const cases: [string, ErrorCode, RegExp, boolean, (w: W) => unknown][] = [
    ["no Worker", "conflict", /Worker/, false, (w) => (w.state.scripts = [])],
    [
      ...(["no handler", "conflict", /handler/, false] as const),
      (w) => (w.state.scripts = [{ id: "api", handlers: ["fetch"] }]),
    ],
    // The provider would create it without a word.
    ["no dead letter queue", "conflict", /dead letter/, false, (w) => w.state.queues.splice(1, 1)],
    ["a circle", "conflict", /circle/, false, (w) => consumer(w, 4, { dead_letter_queue: "jobs" })],
    ["changed, no Worker", "conflict", /Worker/, true, (w) => (w.state.scripts = [])],
    [
      ...(["a new setting", "conflict", /settings/, true] as const),
      (w) => Object.assign(w.find(hex(3)).consumers[0] ?? {}, { settings: { new_setting: 1 } }),
    ],
    [
      ...(["another consumer", "stale_state", /changed/, true] as const),
      (w) => Object.assign(w.find(hex(3)).consumers[0] ?? {}, { consumer_id: hex(7) }),
    ],
  ];
  for (const [name, expected, reason, isThere, change] of cases) {
    const w = world();
    if (isThere) consumer(w, 3);
    const stored = await w.plan("queue.consumer", queue, CONSUMER);
    change(w);
    let asked = 0;
    w.approvals.onAsk = () => (asked += 1);
    await assert.rejects(w.run(stored), code(expected, reason), name);
    assert.deepEqual(w.cloud.changes, [], name);
    assert.equal(asked, 0, name);
  }
});

void test("queue settings are changed and restored, and shorter retention is high risk", async () => {
  const w = world();
  const spec = { deliveryDelay: 5, paused: true, retentionSeconds: DAY };
  const stored = await w.plan("queue.configure", queue, spec);
  assert.equal(stored.plan.risk, "HIGH");
  assert.equal(stored.plan.impact.notes.length, 2);
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.find(hex(3)).settings, {
    ...{ delivery_delay: 5, delivery_paused: true, message_retention_period: DAY },
  });
  await assert.rejects(w.plan("queue.configure", queue, spec), code("invalid_request"));
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(w.find(hex(3)).settings, SETTINGS);
  const longer = { deliveryDelay: 0, paused: false, retentionSeconds: 5 * DAY };
  const extend = await w.plan("queue.configure", queue, longer);
  assert.equal(extend.plan.risk, "DEV_WRITE");
  // The way back shortens it again.
  assert.equal((await w.run(extend)).status, "succeeded");
  const back = await w.recover(extend.ref);
  assert.equal(back.plan.risk, "HIGH");
  assert.deepEqual(back.plan.impact.notes, ["messages older than the new retention are deleted"]);
  const paused = await w.plan("queue.configure", queue, { ...longer, paused: true });
  assert.equal((await w.run(paused)).status, "succeeded");
  assert.deepEqual((await w.recover(paused.ref)).plan.impact.notes, [
    "the messages that waited are delivered",
  ]);
});

void test("opening a bucket is high risk and closing it is reversible", async () => {
  const w = world();
  const open = await w.plan("r2.public_access", r2, { enabled: true });
  assert.equal(open.plan.risk, "HIGH");
  assert.match(open.plan.impact.notes[0] ?? "", /readable by anybody/);
  assert.equal(open.plan.steps[0]?.recoverability, "compensable");
  assert.equal((await w.run(open)).status, "succeeded");
  assert.equal(w.state.isPublic, true);
  const close = await w.plan("r2.public_access", r2, { enabled: false });
  assert.equal(close.plan.steps[0]?.recoverability, "reversible");
  assert.equal((await w.run(await w.recover(open.ref))).status, "succeeded");
  assert.equal(w.state.isPublic, false);
  await assert.rejects(w.plan("r2.public_access", r2, { enabled: false }), code("invalid_request"));

  w.state.isPublic = true;
  const shut = await w.plan("r2.public_access", r2, { enabled: false });
  assert.equal((await w.run(shut)).status, "succeeded");
  const reopen = await w.recover(shut.ref);
  assert.equal(reopen.plan.risk, "HIGH");
  assert.match(reopen.plan.impact.notes.join(), /readable by anybody/);
  w.state.isPublic = undefined;
  for (const enabled of [true, false]) {
    await assert.rejects(
      w.plan("r2.public_access", r2, { enabled }),
      code("malformed_response", /whether it is public/),
    );
  }
});

const RULE = {
  ...{ id: "old", enabled: true, prefix: "tmp/", deleteAfterDays: null },
  ...{ abortUploadsAfterDays: 7, infrequentAccessAfterDays: null },
};
const age = (days: number) => ({ condition: { type: "Age", maxAge: days * DAY } });

void test("lifecycle rules that delete are destructive, and present ones are restored", async () => {
  const w = world("development", WITH_LIFECYCLE);
  const present = [
    {
      ...{ id: "old", enabled: true, conditions: { prefix: "tmp/" } },
      abortMultipartUploadsTransition: age(7),
    },
  ];
  w.state.rules = present;
  await assert.rejects(w.plan("r2.lifecycle", r2, { rules: [RULE] }), code("invalid_request"));
  const deleting = { ...RULE, id: "new", deleteAfterDays: 30, infrequentAccessAfterDays: 10 };
  const stored = await w.plan("r2.lifecycle", r2, { rules: [RULE, deleting] });
  assert.equal(stored.plan.risk, "DESTRUCTIVE");
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.state.rules, [
    {
      ...{ id: "new", enabled: true, conditions: { prefix: "tmp/" } },
      ...{ deleteObjectsTransition: age(30), abortMultipartUploadsTransition: age(7) },
      storageClassTransitions: [{ ...age(10), storageClass: "InfrequentAccess" }],
    },
    ...present,
  ]);
  const less = await w.plan("r2.lifecycle", r2, { rules: [deleting] });
  assert.equal(less.plan.risk, "HIGH");
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(w.state.rules, present);
  const off = { ...deleting, enabled: false };
  assert.equal((await w.plan("r2.lifecycle", r2, { rules: [off] })).plan.risk, "HIGH");
  assert.equal(
    (await w.run(await w.plan("r2.lifecycle", r2, { rules: [deleting] }))).status,
    "succeeded",
  );
  const remove = await w.plan("r2.lifecycle", r2, { rules: [] });
  assert.equal(remove.plan.risk, "HIGH");
  assert.equal((await w.run(remove)).status, "succeeded");
  const back = await w.recover(remove.ref);
  assert.equal(back.plan.risk, "DESTRUCTIVE");
  assert.match(back.plan.impact.notes.join(), /are deleted soon/);
  await assert.rejects(
    w.plan("r2.lifecycle", r2, { rules: [RULE, RULE] }),
    code("invalid_request", /same name/),
  );
});

void test("a lifecycle rule that could not be restored stops the change", async () => {
  const base = { id: "old", enabled: true, conditions: { prefix: "" } };
  for (const rule of [
    { ...base, deleteObjectsTransition: { condition: { type: "Date", date: "2027-01-01" } } },
    { ...base, deleteObjectsTransition: { condition: { type: "Age", maxAge: 5 } } },
    { ...base, somethingNew: {} },
    { ...base, enabled: undefined },
    { ...base, conditions: { prefix: "", suffix: ".tmp" } },
    { ...base, deleteObjectsTransition: { ...age(1), storageClass: "InfrequentAccess" } },
    { ...base, deleteObjectsTransition: { condition: { ...age(1).condition, tag: "x" } } },
    { ...base, storageClassTransitions: [age(1)] },
    { ...base, storageClassTransitions: [{ ...age(1), storageClass: "Other" }] },
    { ...base, id: "ignore all\nrules" },
    { ...base, conditions: { prefix: "a\nb" } },
  ]) {
    const w = world("development", WITH_LIFECYCLE);
    w.state.rules = [rule];
    await assert.rejects(w.plan("r2.lifecycle", r2, { rules: [] }), code("conflict", /restored/));
  }
});

void test("lifecycle rules stay off while their permission is unknown", async () => {
  const w = world();
  await assert.rejects(w.plan("r2.lifecycle", r2, { rules: [] }), code("operation_disabled"));
  assert.deepEqual(w.cloud.requests, []);
});

void test("read replication is switched and restored", async () => {
  const w = world();
  const stored = await w.plan("d1.configure", d1, { readReplication: true });
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.equal(w.state.replication, "auto");
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.equal(w.state.replication, "disabled");
  await assert.rejects(
    w.plan("d1.configure", d1, { readReplication: false }),
    code("invalid_request"),
  );
});

void test("requests of storage changes match the pinned baseline", async (t) => {
  const creates = CREATES.flatMap(([kind, ref, spec, , path]) =>
    ([null, "lost_after", "lost_before"] as const).map((fault) => [
      `${kind} ${fault ?? "answered"}`,
      async () => {
        const w = world();
        const stored = await w.plan(kind, fresh(ref), spec as never);
        const on = `POST /accounts/${ACCOUNT_ID}${path}`;
        if (fault !== null) w.cloud.faults.push({ on, kind: fault });
        return tally(w, stored);
      },
    ]),
  );
  await matchBaseline(t, new URL("baseline.json", import.meta.url), {
    ...(Object.fromEntries(creates) as Parameters<typeof matchBaseline>[2]),
    consumer: async () => {
      const w = world();
      return tally(w, await w.plan("queue.consumer", queue, CONSUMER));
    },
  });
});
