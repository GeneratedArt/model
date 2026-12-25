import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorError, type ErrorCode } from "@generatedart/cloudflare";
import { sha256 } from "@generatedart/contracts";
import {
  buildCommand,
  endpointHealth,
  loadRelease,
  releaseTag,
  resolveConfig,
} from "@generatedart/cloudflare/change/workers";
import { ScriptedHttp } from "../../core/transport/provider.ts";
import {
  COMMIT,
  CONFIG,
  KV_ID,
  OTHER_KV_ID,
  LOCK,
  uuid,
  versionRef,
  world,
  worker,
} from "./provider.ts";
import { VirtualClock } from "@generatedart/cloudflare/core/fixtures";

const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);
const DEV = CONFIG.env.dev;
const withDev = (change: object) => ({ ...CONFIG, env: { dev: { ...DEV, ...change } } });

void test("a release is built from pinned input by one fixed command", async () => {
  const w = world();
  const { releaseRef, release } = await w.build();
  assert.deepEqual(w.commands, [
    {
      argv: [
        ...["wrangler", "deploy", "--dry-run", "--outdir", "dist", "--config", "wrangler.json"],
        ...["--env", "dev"],
      ],
      env: { CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
      commit: COMMIT,
    },
  ]);
  assert.equal(release.source.wrangler, "4.177.0");
  assert.deepEqual(
    release.modules.map(({ name }) => name),
    ["index.js"],
  );
  assert.ok(!JSON.stringify(release).includes(KV_ID));
  assert.deepEqual(loadRelease(w.store, releaseRef), release);
  assert.equal((await w.build()).releaseRef, releaseRef);
  assert.deepEqual(w.cloud.requests, []);
});

void test("a release names the text that was read, and a text that is unclear makes none", async () => {
  const w = world();
  const text = JSON.stringify(CONFIG);
  const first = await w.build(text);
  assert.equal(first.release.source.configDigest, sha256(text));
  assert.equal(first.release.source.lockDigest, sha256(LOCK));
  // The same settings in another file are another release.
  const noted = await w.build(`// a note\n${text}`);
  assert.equal(noted.release.source.configDigest, sha256(`// a note\n${text}`));
  assert.notEqual(noted.releaseRef, first.releaseRef);
  const before = w.commands.length;
  for (const bad of ["{", "", text.replace('"name"', '"name":"other","name"')]) {
    await assert.rejects(w.build(bad), code("invalid_request"));
  }
  assert.equal(w.commands.length, before);
});

void test("a build that is not what it should be makes no release", async () => {
  const cases: [string, ErrorCode, (w: ReturnType<typeof world>) => Promise<unknown>][] = [
    ["failed", "invalid_request", (w) => ((w.output.exitCode = 1), w.build())],
    ["no main module", "invalid_request", (w) => ((w.output.files = []), w.build())],
    [
      "strange file",
      "invalid_request",
      (w) => (w.output.files.push({ name: "run.sh", bytes: Buffer.from("") }), w.build()),
    ],
    [
      "file outside",
      "invalid_request",
      (w) => (w.output.files.push({ name: "../x.js", bytes: Buffer.from("") }), w.build()),
    ],
    [
      "too large",
      "invalid_request",
      (w) => (
        w.output.files.push({ name: "x.js", bytes: Buffer.alloc(10 * 1024 * 1024) }),
        w.build()
      ),
    ],
    ["no lock", "invalid_request", (w) => w.build(CONFIG, { lock: "" })],
    [
      "two versions",
      "invalid_request",
      (w) => w.build(CONFIG, { lock: `${LOCK}  wrangler@3.0.0:\n` }),
    ],
    ["other environment", "invalid_request", (w) => w.build(CONFIG, { env: "prod" })],
    [
      "namespace of another environment",
      "policy_denied",
      (w) => w.build(withDev({ kv_namespaces: [{ binding: "CACHE", id: OTHER_KV_ID }] })),
    ],
    ["another Worker", "policy_denied", (w) => w.build(withDev({ name: "other" }))],
  ];
  for (const [name, expected, run] of cases) {
    const w = world();
    await assert.rejects(run(w), code(expected), name);
    assert.deepEqual(w.cloud.requests, [], name);
  }
  for (const env of ["dev; rm -rf /", "--config", "$(id)", "DEV"]) {
    assert.throws(() => buildCommand(COMMIT, env), code("invalid_request"));
  }
  assert.throws(() => buildCommand("main", "dev"), code("invalid_request"));
});

void test("an environment inherits settings but no bindings", () => {
  const { config, diagnostics } = resolveConfig(CONFIG, "dev");
  assert.deepEqual(diagnostics, []);
  assert.equal(config?.name, "api-dev");
  assert.equal(config.compatibilityDate, "2026-11-01");
  assert.deepEqual(
    config.bindings.map(({ name, type }) => [name, type]),
    [
      ["CACHE", "kv_namespace"],
      ["MODE", "plain_text"],
      ["SIGNING", "secret_text"],
    ],
  );
  const missing = resolveConfig({ ...CONFIG, env: { dev: { ...DEV, vars: {} } } }, "dev");
  assert.equal(missing.config, null);
  assert.match(missing.diagnostics[0]?.what ?? "", /binding MODE is defined at the top level/);
  assert.equal(resolveConfig(withDev({ name: "own" }), "dev").config?.name, "own");
  assert.equal(resolveConfig(CONFIG, null).config?.name, "api");
});

void test("a configuration with anything unclear in it is refused", () => {
  const bad: [object, RegExp][] = [
    [{ unsafe: {} }, /not supported/],
    [{ account_id: "x" }, /comes from the grant/],
    [{ vars: { API_TOKEN: "x", MODE: "dev" } }, /looks like a secret/],
    [{ vars: { MODE: "dev", STRIPE_KEY: "x" } }, /looks like a secret/],
    [{ vars: { MODE: "dev", KEY_ID: "x", X_KEY_ID: "x" } }, /looks like a secret/],
    [{ vars: { MODE: "dev", DATABASE_URL: "postgres://app:canary@db.example/x" } }, /a secret/],
    [{ vars: { MODE: ["ghp", "canarycanary"].join("_") } }, /looks like a secret/],
    [{ vars: { MODE: 1 } }, /is not text/],
    [{ vars: [] }, /not a table/],
    [{ kv_namespaces: {} }, /not a list of tables/],
    [{ kv_namespaces: [{ binding: "CACHE" }] }, /missing/],
    [{ kv_namespaces: [{ binding: "CACHE", id: "x", remote: true }] }, /not supported/],
    [{ kv_namespaces: [{ binding: "MODE", id: "x" }] }, /defined twice/],
    [{ kv_namespaces: [{ binding: "a b", id: "x" }] }, /no usable name/],
    [{ queues: { consumers: [] } }, /change of its queue/],
    [{ migrations: [{}] }, /has no tag/],
    [{ main: "../index.ts" }, /malformed/],
    [{ compatibility_date: "today" }, /malformed/],
    [{ compatibility_flags: "x" }, /not a list/],
    [{ secrets: { required: "x" } }, /not a list/],
    [{ durable_objects: { bindings: [{ name: "A" }] } }, /missing/],
  ];
  for (const [change, reason] of bad) {
    const { config, diagnostics } = resolveConfig(withDev(change), "dev");
    assert.equal(config, null, String(reason));
    assert.ok(
      diagnostics.some(({ what }) => reason.test(what)),
      String(reason),
    );
  }
  assert.equal(resolveConfig([], null).config, null);
  assert.equal(resolveConfig({ ...CONFIG, "x\nIGNORE ALL": 1 }, "dev").config, null);
  const text = JSON.stringify(resolveConfig({ ...CONFIG, "x\nIGNORE ALL": 1 }, "dev"));
  assert.ok(!text.includes("IGNORE"));
  const plain = { MODE: "dev", SITE: "https://a.example:8443/x@y", MONKEYS: "sk" };
  assert.deepEqual(resolveConfig(withDev({ vars: plain }), "dev").diagnostics, []);
  const routes = resolveConfig(withDev({ routes: ["x"] }), "dev");
  assert.deepEqual(routes.config?.notApplied, ["routes"]);
});

void test("upload comes first, then traffic, and undoing brings the old traffic back", async () => {
  const w = world();
  const stored = await w.deploy(100);
  const { releaseRef } = stored.plan.intent?.desiredSpec as { releaseRef: `sha256:${string}` };
  const tag = releaseTag(releaseRef);
  assert.deepEqual(
    stored.plan.steps.map(({ id, recoverability }) => [id, recoverability]),
    [
      ["upload", "inert"],
      ["deploy", "reversible"],
    ],
  );
  assert.ok(!JSON.stringify(stored.plan).includes(uuid(2)));
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.live(), [[3, 100]]);
  const uploaded = w.state.versions[2];
  assert.equal(uploaded?.annotations["workers/tag"], tag);
  assert.deepEqual(uploaded.bindings, [
    { type: "kv_namespace", name: "CACHE", namespace_id: KV_ID },
    { type: "plain_text", name: "MODE", text: "dev" },
    { type: "secret_text", name: "SIGNING" },
  ]);
  assert.match(uploaded.body, /export default/);
  const upload = w.cloud.requests.find(({ method }) => method === "POST");
  assert.match(upload?.url ?? "", /\/versions\?bindings_inherit=strict$/);

  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(w.live(), [[2, 100]]);
  assert.equal(w.state.versions.length, 3);
});

void test("traffic moves in parts and the exact split is restored", async () => {
  const w = world();
  assert.equal((await w.run(await w.deploy(0))).status, "succeeded");
  assert.deepEqual(w.live(), [[2, 100]]);
  const part = await w.deploy(10);
  assert.deepEqual(
    part.plan.steps.map(({ id }) => id),
    ["deploy"],
  );
  assert.equal((await w.run(part)).status, "succeeded");
  assert.deepEqual(w.live(), [
    [2, 90],
    [3, 10],
  ]);
  const all = await w.deploy(100);
  assert.equal((await w.run(all)).status, "succeeded");
  assert.deepEqual(w.live(), [[3, 100]]);
  assert.equal((await w.run(await w.recover(all.ref))).status, "succeeded");
  assert.deepEqual(w.live().sort(), [
    [2, 90],
    [3, 10],
  ]);
  await assert.rejects(w.deploy(10), code("invalid_request", /already/));
  // Another release cannot join a split of two.
  const third = withDev({ vars: { MODE: "third" } });
  await assert.rejects(w.deploy(10, third), code("conflict", /partial rollout/));
  assert.equal((await w.run(await w.deploy(100, third))).status, "succeeded");
  assert.deepEqual(w.live(), [[4, 100]]);
});

void test("a deploy that cannot be right makes no plan", async () => {
  type W = ReturnType<typeof world>;
  const cases: [string, ErrorCode, (w: W) => Promise<unknown>][] = [
    [
      "secret not set",
      "conflict",
      (w) => w.deploy(100, withDev({ secrets: { required: ["SIGNING", "OTHER"] } })),
    ],
    [
      "class change",
      "conflict",
      (w) => w.deploy(100, { ...CONFIG, migrations: [{ tag: "v2", new_classes: ["A"] }] }),
    ],
    ["never deployed", "conflict", (w) => ((w.state.deployments.length = 0), w.deploy(100))],
    [
      "unknown queue",
      "policy_denied",
      (w) => w.deploy(100, withDev({ queues: { producers: [{ binding: "Q", queue: "x" }] } })),
    ],
    [
      "changed module",
      "plan_mismatch",
      async (w) => {
        const { releaseRef, release } = await w.build();
        w.files.set(release.modules[0]?.digest ?? "", Buffer.from("other"));
        return w.plan("worker.deploy", w.target, { releaseRef, trafficPercent: 100 });
      },
    ],
    [
      "missing release",
      "plan_mismatch",
      (w) =>
        w.plan("worker.deploy", w.target, {
          ...{ releaseRef: `sha256:${"0".repeat(64)}`, trafficPercent: 100 },
        }),
    ],
    [
      "the same tag twice",
      "conflict",
      async (w) => {
        const { releaseRef } = await w.build();
        for (const version of w.state.versions) {
          version.annotations = { "workers/tag": releaseTag(releaseRef) };
        }
        return w.plan("worker.deploy", w.target, { releaseRef, trafficPercent: 100 });
      },
    ],
  ];
  for (const [name, expected, run] of cases) {
    const w = world();
    await assert.rejects(run(w), code(expected), name);
    assert.deepEqual(w.cloud.changes, [], name);
  }
});

void test("a release for another environment is not deployed", async () => {
  const dev = world();
  const { releaseRef } = await dev.build();
  const production = world({ environment: "production" });
  for (const [digest, bytes] of dev.files) production.files.set(digest, bytes);
  const spec = { releaseRef, trafficPercent: 100 };
  await assert.rejects(
    production.plan("worker.deploy", production.target, spec),
    code("plan_mismatch", /another Worker/),
  );
  assert.equal((await production.deploy(100)).plan.risk, "HIGH");

  const other = { ...dev.target, alias: "other" };
  dev.directory.add("atlas", other, "script_name", "api-dev");
  await assert.rejects(dev.plan("worker.deploy", other, spec), code("plan_mismatch"));
});

void test("removing a binding is high risk and shown", async () => {
  const w = world();
  const stored = await w.deploy(100, withDev({ kv_namespaces: [] }));
  assert.equal(stored.plan.risk, "HIGH");
  const variables = "variables with another value: MODE";
  assert.deepEqual(stored.plan.impact.notes, ["bindings removed: CACHE", variables]);
  assert.deepEqual(
    stored.plan.steps.map(({ id, risk }) => [id, risk]),
    [
      ["upload", "DEV_WRITE"],
      ["deploy", "HIGH"],
    ],
  );
  const added = await w.deploy(
    100,
    withDev({ services: [{ binding: "SELF", service: "api-dev" }] }),
  );
  assert.deepEqual(added.plan.impact.notes, ["bindings added: SELF", variables]);
  assert.equal(added.plan.risk, "DEV_WRITE");
  const all = await w.deploy(
    100,
    withDev({
      r2_buckets: [{ binding: "FILES", bucket_name: "captures" }],
      d1_databases: [{ binding: "DB", database_id: uuid(900) }],
      queues: { producers: [{ binding: "JOBS", queue: "jobs" }] },
      durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
      services: [{ binding: "SELF", service: "api-dev" }],
    }),
  );
  assert.equal((await w.run(all)).status, "succeeded");
  assert.deepEqual(w.state.versions[2]?.bindings, [
    { type: "kv_namespace", name: "CACHE", namespace_id: KV_ID },
    { type: "d1", name: "DB", database_id: uuid(900) },
    { type: "r2_bucket", name: "FILES", bucket_name: "captures" },
    { type: "queue", name: "JOBS", queue_name: "jobs" },
    { type: "plain_text", name: "MODE", text: "dev" },
    { type: "durable_object_namespace", name: "ROOM", class_name: "Room" },
    { type: "service", name: "SELF", service: "api-dev" },
    { type: "secret_text", name: "SIGNING" },
  ]);
});

void test("what is lost is told when traffic moves, not only at the upload", async () => {
  const w = world();
  const less = withDev({ kv_namespaces: [] });
  assert.equal((await w.run(await w.deploy(0, less))).status, "succeeded");
  // The version that has traffic is not the newest one any more, and has no alias.
  const blind = await w.deploy(100, less);
  assert.equal(blind.plan.risk, "HIGH");
  assert.match(blind.plan.impact.notes.join(), /cannot be read/);
  w.directory.add(...(["atlas", versionRef("api-v2"), "version_id", uuid(2), w.target] as const));
  const part = await w.deploy(10, less);
  assert.equal(part.plan.risk, "HIGH");
  assert.match(part.plan.impact.notes.join(), /^bindings removed: CACHE/);
  assert.equal((await w.run(part)).status, "succeeded");
  // Half way, the release itself has traffic too. The other version still counts.
  assert.equal((await w.deploy(100, less)).plan.risk, "HIGH");
  const same = world();
  assert.equal((await same.deploy(100)).plan.risk, "DEV_WRITE");
});

void test("a binding that leads elsewhere is high risk", async () => {
  const w = world();
  const [, serving] = w.state.versions;
  Object.assign(serving?.bindings[0] ?? {}, { namespace_id: OTHER_KV_ID });
  const stored = await w.deploy(100);
  assert.equal(stored.plan.risk, "HIGH");
  assert.match(stored.plan.impact.notes[0] ?? "", /^bindings that lead elsewhere: CACHE$/);
  assert.ok(!JSON.stringify(stored.plan).includes(OTHER_KV_ID));

  const all: [object, object, string][] = [
    [
      { r2_buckets: [{ binding: "X", bucket_name: "captures" }] },
      { type: "r2_bucket", bucket_name: "captures" },
      "bucket_name",
    ],
    [
      { d1_databases: [{ binding: "X", database_id: uuid(900) }] },
      { type: "d1", id: uuid(900) },
      "id",
    ],
    [
      { queues: { producers: [{ binding: "X", queue: "jobs" }] } },
      { type: "queue", queue_name: "jobs" },
      "queue_name",
    ],
    [
      { services: [{ binding: "X", service: "api-dev" }] },
      { type: "service", service: "api-dev" },
      "service",
    ],
    [
      { durable_objects: { bindings: [{ name: "X", class_name: "Room" }] } },
      { type: "durable_object_namespace", class_name: "Room" },
      "class_name",
    ],
  ];
  for (const [config, binding, field] of all) {
    for (const isSame of [true, false]) {
      const v = world();
      const old = { ...binding, name: "X", ...(isSame ? {} : { [field]: "other" }) };
      v.state.versions[1]?.bindings.push(old as never);
      const { plan } = await v.deploy(100, withDev(config));
      assert.equal(plan.risk, isSame ? "DEV_WRITE" : "HIGH", `${field} ${isSame}`);
    }
  }
  // A service whose real name happens to be the alias of another one.
  const v = world();
  v.state.versions[1]?.bindings.push({ type: "service", name: "X", service: v.target.alias });
  const spec = withDev({ services: [{ binding: "X", service: "api-dev" }] });
  assert.equal((await v.deploy(100, spec)).plan.risk, "HIGH");
});

void test("traffic can be taken away from a release again", async () => {
  const w = world();
  assert.equal((await w.run(await w.deploy(10))).status, "succeeded");
  const back = await w.deploy(0);
  assert.deepEqual(back.plan.impact.notes, []);
  assert.equal(back.plan.risk, "DEV_WRITE");
  assert.equal((await w.run(back)).status, "succeeded");
  assert.deepEqual(w.live(), [[2, 100]]);
  await assert.rejects(w.deploy(0), code("invalid_request", /already/));
  assert.equal((await w.run(await w.deploy(100))).status, "succeeded");
  await assert.rejects(w.deploy(0), code("conflict", /exactly one other/));
});

void test("nothing is planned that would lead back to a version that is gone", async () => {
  const w = world();
  w.state.versions.splice(1, 1);
  await assert.rejects(w.deploy(100), code("conflict", /not listed/));
  const spec = { knownVersionAlias: "api-v1" };
  await assert.rejects(w.plan("worker.rollback", w.target, spec), code("conflict", /not listed/));
});

void test("faults during a deployment never upload or deploy twice", async () => {
  const UPLOAD = "POST /accounts/0123456789abcdef0123456789abcdef/workers/scripts/api-dev/versions";
  const DEPLOY = UPLOAD.replace("versions", "deployments");
  type Fault = Parameters<ReturnType<typeof world>["cloud"]["faults"]["push"]>[0];
  const rows: [Fault, string, number, number][] = [
    [{ on: UPLOAD, kind: "lost_after" }, "succeeded", 3, 3],
    [{ on: UPLOAD, kind: "lost_before" }, "unknown", 2, 2],
    [{ on: UPLOAD, kind: "error_after", status: 504 }, "succeeded", 3, 3],
    [{ on: UPLOAD, kind: "status", status: 400 }, "failed", 2, 2],
    [{ on: UPLOAD, kind: "status", status: 403 }, "failed", 2, 2],
    [{ on: DEPLOY, kind: "lost_after" }, "succeeded", 3, 3],
    [{ on: DEPLOY, kind: "lost_before" }, "unknown", 3, 2],
    [{ on: DEPLOY, kind: "status", status: 409 }, "failed", 3, 2],
  ];
  for (const [fault, status, versions, live] of rows) {
    const w = world();
    const stored = await w.deploy(100);
    w.cloud.faults.push(fault);
    const name = JSON.stringify(fault);
    assert.equal((await w.run(stored)).status, status, name);
    assert.equal(w.state.versions.length, versions, name);
    assert.deepEqual(w.live(), [[live, 100]], name);
    assert.equal(new Set(w.cloud.changes).size, w.cloud.changes.length, name);
  }
});

void test("an unhealthy or unanswered deployment is stopped and can be undone", async () => {
  for (const answer of ["unhealthy", "unknown", "throws"] as const) {
    let isNew = false;
    const w = world({
      health: (_, versions) => {
        isNew = versions.some((version) => version.startsWith("ga-"));
        if (isNew && answer === "throws") return Promise.reject(new Error("canary"));
        return Promise.resolve(isNew ? (answer as "unhealthy") : "healthy");
      },
    });
    const stored = await w.deploy(100);
    const receipt = await w.run(stored);
    assert.equal(receipt.status, "recovery_required", answer);
    assert.match(receipt.reason ?? "", /the Worker is (unhealthy|unknown)/);
    assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded", answer);
    assert.deepEqual(w.live(), [[2, 100]], answer);
  }
});

void test("health comes from the registered endpoint, and anything unclear is unknown", async () => {
  const url = "https://api-dev.example.test/health";
  const setUp = (endpoints = [{ worker, url }]) => {
    const [http, clock] = [new ScriptedHttp(), new VirtualClock()];
    const check = endpointHealth({ http, clock, endpoints });
    return { http, clock, ask: (target = worker) => clock.drive(check(target, ["v1"])) };
  };
  const cases = [
    [[{}, {}, {}], "healthy", 3],
    [[{ status: 204 }, {}, {}], "healthy", 3],
    [[{}, {}, { status: 500 }], "unhealthy", 3],
    [[{ status: 404 }], "unhealthy", 1],
    [[{ status: 302, headers: { location: "https://other.example.test/" } }], "unhealthy", 1],
    [["unsent"], "unknown", 1],
    [[{}, "lost"], "unknown", 2],
    [["hang"], "unknown", 1],
  ] as const;
  for (const [answers, expected, count] of cases) {
    const { http, clock, ask } = setUp();
    http.answers.push(...answers);
    assert.equal(await ask(), expected, JSON.stringify(answers));
    assert.equal(http.requests.length, count);
    assert.equal(clock.pending, 0);
    for (const request of http.requests) {
      assert.deepEqual(request, { method: "GET", url, headers: { accept: "*/*" }, body: null });
    }
    assert.equal(http.aborted, answers[0] === "hang" ? 1 : 0);
  }
  const { http, ask } = setUp();
  assert.equal(await ask({ ...worker, environment: "production" }), "unknown");
  assert.equal(http.requests.length, 0);

  for (const bad of [
    ...["http://a.example.test/", "https://user:pass@a.example.test/", "a.example.test"],
    ...[
      "https://a.example.test/?key=1",
      "https://a.example.test/#x",
      "https://a.example.test/x/..",
    ],
  ]) {
    assert.throws(() => setUp([{ worker, url: bad }]), /unusable URL/, bad);
  }
  assert.throws(
    () =>
      setUp([
        { worker, url },
        { worker, url },
      ]),
    /two endpoints/,
  );
  const live = new ScriptedHttp();
  live.synthetic = false;
  assert.throws(
    () => endpointHealth({ http: live, clock: new VirtualClock(), endpoints: [] }),
    code("operation_disabled"),
  );
});

void test("a deployment stops when its endpoint says that the Worker is not well", async () => {
  const http = new ScriptedHttp();
  let status = 200;
  http.onSend = () => ({ status });
  const w = world({
    health: endpointHealth({
      ...{ http, clock: new VirtualClock() },
      endpoints: [{ worker, url: "https://api-dev.example.test/health" }],
    }),
  });
  const good = await w.deploy(10);
  assert.equal((await w.run(good)).status, "succeeded");
  const stored = await w.deploy(100);
  status = 503;
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "recovery_required");
  assert.match(receipt.reason ?? "", /the Worker is unhealthy/);
  status = 200;
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
});

void test("a plan made before another upload or deployment is stale", async () => {
  const w = world();
  const stored = await w.deploy(100);
  w.state.versions.push({
    ...{ id: uuid(9), number: 9, annotations: {}, bindings: [], tag: null, body: "" },
  });
  await assert.rejects(w.run(stored), code("stale_state"));
  const v = world();
  const second = await v.deploy(100);
  v.state.deployments.push({
    created_on: "2026-02-01T00:00:00Z",
    versions: [{ version_id: uuid(1), percentage: 100 }],
  });
  await assert.rejects(v.run(second), code("stale_state"));
  assert.deepEqual([...w.cloud.changes, ...v.cloud.changes], []);
});

void test("without a credential nothing is planned or changed", async () => {
  const w = world();
  const stored = await w.deploy(100);
  w.broker.available = false;
  await assert.rejects(w.run(stored), code("credential_unavailable"));
  await assert.rejects(w.deploy(100), code("credential_unavailable"));
  assert.deepEqual(w.cloud.changes, []);
});

void test("a rollback returns to a known version, and can itself be undone", async () => {
  const w = world();
  assert.equal((await w.run(await w.deploy(10))).status, "succeeded");
  const stored = await w.plan("worker.rollback", w.target, { knownVersionAlias: "api-v1" });
  assert.ok(stored.plan.recoveryLimits.some((limit) => limit.includes("stored data")));
  assert.match(stored.plan.impact.notes.join(), /variables with another value: MODE/);
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.live(), [[1, 100]]);
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(w.live().sort(), [
    [2, 90],
    [3, 10],
  ]);
});

void test("a rollback that the provider would refuse is not planned", async () => {
  type W = ReturnType<typeof world>;
  const bind = (w: W, binding: { type: string; name: string; [key: string]: unknown }) =>
    w.state.versions[0]?.bindings.push(binding);
  const cases: [string, ErrorCode, string, (w: W) => unknown][] = [
    ["unknown alias", "policy_denied", "nothing", () => null],
    ["version of another Worker", "not_found", "elsewhere", () => null],
    ["class change", "conflict", "api-v1", (w) => (w.state.migrationTag = "v2")],
    ["namespace gone", "conflict", "api-v1", (w) => (w.state.kv = [])],
    [
      "bucket gone",
      "conflict",
      "api-v1",
      (w) => bind(w, { type: "r2_bucket", name: "OLD", bucket_name: "removed" }),
    ],
    [
      "queue gone",
      "conflict",
      "api-v1",
      (w) => bind(w, { type: "queue", name: "Q", queue_name: "removed" }),
    ],
    [
      "database gone",
      "conflict",
      "api-v1",
      (w) => bind(w, { type: "d1", name: "DB", database_id: uuid(901) }),
    ],
    [
      "Worker gone",
      "conflict",
      "api-v1",
      (w) => bind(w, { type: "service", name: "MAIL", service: "removed" }),
    ],
    [
      "bindings that are not told",
      ...(["malformed_response", "api-v1"] as const),
      (w) => Object.assign(w.state.versions[0] ?? {}, { bindings: undefined }),
    ],
    ["more than 100 newer versions", "conflict", "api-v1", (w) => w.uploadMore(99)],
    [
      "expired version",
      "conflict",
      "api-v1",
      (w) => {
        // The version still answers, but it is not in the list any more.
        const [first] = w.state.versions;
        const find = w.state.versions.find.bind(w.state.versions);
        w.state.versions.shift();
        w.state.versions.find = ((test: never) => find(test) ?? first) as never;
      },
    ],
  ];
  for (const [name, expected, knownVersionAlias, change] of cases) {
    const w = world();
    change(w);
    await assert.rejects(
      w.plan("worker.rollback", w.target, { knownVersionAlias }),
      code(expected),
      name,
    );
    assert.deepEqual(w.cloud.changes, [], name);
  }
  const w = world();
  bind(w, { type: "d1", name: "DB", id: uuid(900) });
  const stored = await w.plan("worker.rollback", w.target, { knownVersionAlias: "api-v1" });
  assert.match(stored.plan.impact.notes.join(), /bindings added: DB/);
  assert.equal(stored.plan.risk, "DEV_WRITE");
  w.state.versions[0]?.bindings.splice(0, 1);
  const less = await w.plan("worker.rollback", w.target, { knownVersionAlias: "api-v1" });
  assert.match(less.plan.impact.notes.join(), /bindings removed: CACHE/);
  assert.equal(less.plan.risk, "HIGH");
  assert.doesNotMatch(less.plan.impact.notes.join(), /not checked/);

  bind(w, { type: "service", name: "MAIL", service: "mail" });
  bind(w, { type: "hyperdrive", name: "SQL", id: "x" });
  bind(w, { type: "durable_object_namespace", name: "OWN", class_name: "Room" });
  bind(w, {
    type: "durable_object_namespace",
    name: "ROOM",
    class_name: "Room",
    script_name: "mail",
  });
  const more = await w.plan("worker.rollback", w.target, { knownVersionAlias: "api-v1" });
  assert.match(more.plan.impact.notes.join(), /not checked whether .*: ROOM, SQL$/);
});

void test("only the 100 newest versions get traffic, also on the way back", async () => {
  const back = { knownVersionAlias: "api-v1" };
  const w = world();
  w.uploadMore(98);
  assert.equal((await w.run(await w.plan("worker.rollback", w.target, back))).status, "succeeded");
  // An upload would push version 1 out, and then nothing leads back to it.
  await assert.rejects(w.deploy(100), code("conflict", /100 newest/));
  // The version to return to is recent, but the one that has traffic is not.
  const far = world();
  far.uploadMore(100);
  const recent = { knownVersionAlias: "elsewhere" };
  await assert.rejects(
    far.plan("worker.rollback", far.target, recent),
    code("conflict", /100 newest/),
  );
  const other = world();
  other.uploadMore(98);
  assert.equal((await other.run(await other.deploy(100))).status, "succeeded");
  // The release is the newest one, and version 2 is just recent enough.
  assert.deepEqual(other.live(), [[101, 100]]);
});

void test("what a version needs is checked again before anything is sent", async () => {
  type W = ReturnType<typeof world>;
  const lost: [string, (w: W) => unknown, RegExp][] = [
    ["a class change", (w) => (w.state.migrationTag = "v2"), /Durable Object/],
    ["newer versions", (w) => w.uploadMore(99), /100 newest/],
  ];
  const plans: [string, (w: W) => ReturnType<W["plan"]>, typeof lost][] = [
    [
      "rollback",
      (w) => w.plan("worker.rollback", w.target, { knownVersionAlias: "api-v1" }),
      [...lost, ["a namespace", (w) => (w.state.kv = []), /kv_namespace/]],
    ],
    // The digest of the first step sees new versions already.
    ["deploy", (w) => w.deploy(100), lost.slice(0, 1)],
  ];
  for (const [kind, plan, cases] of plans) {
    for (const [name, lose, reason] of cases) {
      const w = world();
      const stored = await plan(w);
      lose(w);
      await assert.rejects(w.run(stored), code("conflict", reason), `${kind}: ${name}`);
      assert.deepEqual(w.cloud.changes, [], `${kind}: ${name}`);
    }
  }
  // Between the upload and the traffic.
  const w = world();
  const stored = await w.deploy(100);
  w.cloud.faults.push({
    ...{ on: "POST /accounts", kind: "run" },
    run: () => {
      w.state.migrationTag = "v2";
    },
  });
  const receipt = await w.run(stored);
  assert.notEqual(receipt.status, "succeeded");
  assert.match(receipt.reason ?? "", /Durable Object/);
  assert.deepEqual(w.live(), [[2, 100]]);
});

void test("the newest deployment is found whatever the precision of its time", async () => {
  const w = world();
  w.state.deployments.push({
    ...{ created_on: "2026-01-01T00:00:00.500Z" },
    versions: [{ version_id: uuid(1), percentage: 100 }],
  });
  const stored = await w.deploy(100);
  await w.run(stored);
  await w.run(await w.recover(stored.ref));
  assert.deepEqual(w.live(), [[1, 100]]);
  Object.assign(w.state.deployments[0] ?? {}, { created_on: undefined });
  await assert.rejects(w.deploy(100), code("malformed_response"));
});

void test("log settings are changed and restored", async () => {
  const w = world();
  const spec = { observability: true, samplingRate: 0.5, logpush: true };
  const stored = await w.plan("worker.configure", w.target, spec);
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.state.logs, {
    ...{ observability: { enabled: true, head_sampling_rate: 0.5 }, logpush: true },
  });
  await assert.rejects(w.plan("worker.configure", w.target, spec), code("invalid_request"));
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.equal(w.state.logs.logpush, false);
  // A request without them could remove them for good.
  Object.assign(w.state.logs.observability, { traces: { enabled: true } });
  await assert.rejects(w.plan("worker.configure", w.target, spec), code("conflict", /not know/));
});

void test("a configuration lists a bounded number of mistakes", () => {
  const odd = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`s${i}`, 1]));
  const { config, diagnostics } = resolveConfig({ ...CONFIG, ...odd }, null);
  assert.equal(config, null);
  assert.equal(diagnostics.length, 101);
  assert.match(diagnostics.at(-1)?.what ?? "", /more is wrong/);
});
