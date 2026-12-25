import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assess,
  bindingRows,
  declaredNames,
  dependencyStatus,
  loadMatrix,
  lostMessages,
  MockApi,
  parseToml,
  queueStatus,
  requiredNames,
  rollbackStatus,
  unreadQueues,
  type DependencyEvidence,
} from "../src/index.ts";

const matrix = loadMatrix();
const NOW = 1_800_000_000_000;

function api() {
  const a = new MockApi(matrix);
  a.now = NOW;
  for (const role of ["collector", "artist", "curator", "steward"] as const) {
    a.users.set(role, { role, wallet: null });
    a.sessions.set(`t-${role}`, { userId: role, expiresAt: NOW + 1000 });
    a.cache.set(`t-${role}`, role);
  }
  a.resources.set("one", { ownerId: "artist", ownerWallet: null, state: "draft" });
  return a;
}
const SUBMIT = "POST /projects/:slug/submit";
const APPROVE = "POST /projects/:slug/approve";

test("no denied request writes, queues or audits anything", () => {
  const a = api();
  for (const r of matrix.routes) {
    if (r.guard === "anonymous") continue;
    for (const token of [undefined, "t-wrong", "t-collector"]) {
      const answer = a.handle({
        route: r.route,
        resourceId: "one",
        ...(token === undefined ? {} : { token }),
      });
      if (answer.status !== 200) assert.equal(a.effects, 0, r.route);
      else {
        // A collector may use some session routes. Start clean after each.
        a.writes.length = a.audit.length = a.queued.length = 0;
      }
    }
  }
  assert.equal(a.resources.get("one")?.state, "draft");
});

test("an allowed change moves the state once and a repeat is refused", () => {
  const a = api();
  const submit = { route: SUBMIT, token: "t-artist", resourceId: "one" };
  assert.equal(a.handle(submit).status, 200);
  const before = a.effects;
  assert.deepEqual(a.handle(submit), { status: 409, at: "state" });
  assert.equal(a.effects, before);
  assert.deepEqual(a.audit, [{ route: SUBMIT, actor: "artist" }]);
});

test("a stale session is refused even when the cache still holds it", () => {
  const a = api();
  a.now = NOW + 1000;
  assert.equal(a.staleInCache("t-artist"), true);
  assert.equal(a.handle({ route: SUBMIT, token: "t-artist", resourceId: "one" }).status, 401);
  const b = api();
  b.sessions.delete("t-artist");
  assert.equal(b.staleInCache("t-artist"), true);
  assert.equal(b.handle({ route: SUBMIT, token: "t-artist", resourceId: "one" }).status, 401);
  assert.equal(api().staleInCache("t-artist"), false);
});

test("a quota refusal writes nothing and a new window clears it", () => {
  const a = api();
  a.limitPerWindow = 1;
  a.handle({ route: "GET /me", token: "t-artist" });
  const blocked = a.handle({ route: SUBMIT, token: "t-artist", resourceId: "one" });
  assert.deepEqual([blocked.status, a.effects], [429, 0]);
  a.nextWindow();
  assert.equal(a.handle({ route: SUBMIT, token: "t-artist", resourceId: "one" }).status, 200);
});

test("a database or cache failure stops the request before any effect", () => {
  for (const faults of [{ db: "read" }, { db: "write" }, { kv: true }] as const) {
    const a = api();
    a.faults = faults;
    assert.equal(a.handle({ route: SUBMIT, token: "t-artist", resourceId: "one" }).status, 500);
    assert.deepEqual([a.effects, a.resources.get("one")?.state], [0, "draft"]);
  }
});

test("a failed queue send after the write loses the message, and a retry cannot repair it", () => {
  const a = api();
  a.resources.set("one", { ownerId: "artist", ownerWallet: null, state: "review" });
  const approve = { route: APPROVE, token: "t-curator", resourceId: "one" };
  const row = matrix.routes.find((r) => r.route === APPROVE);
  assert.ok(row);
  a.faults = { queue: true };
  assert.deepEqual(a.handle(approve), { status: 500, at: "queue" });
  a.faults = {};
  assert.deepEqual(a.handle(approve), { status: 409, at: "state" });
  assert.equal(a.resources.get("one")?.state, "approved");
  assert.deepEqual([lostMessages(a, row), a.queued.length], [1, 0]);
});

const dep = (over: Partial<DependencyEvidence> = {}): DependencyEvidence => ({
  name: "DB",
  kind: "d1",
  configured: "yes",
  observed: "yes",
  exercised: "passed",
  evidenceClass: "observed",
  at: NOW,
  ...over,
});
const status = (over: Partial<DependencyEvidence>) => dependencyStatus(dep(over), NOW, 1000);

test("each kind of evidence answers its own question only", () => {
  assert.equal(status({}), "ready");
  assert.equal(status({ exercised: "unknown" }), "unverified", "configured and observed");
  assert.equal(status({ exercised: "unknown", observed: "unknown" }), "unverified", "configured");
  const nothing = { configured: "unknown", observed: "unknown", exercised: "unknown" } as const;
  assert.equal(status(nothing), "unknown");
  assert.equal(status({ evidenceClass: "synthetic" }), "synthetic-only");
  assert.equal(status({ evidenceClass: null }), "synthetic-only");
  assert.equal(status({ configured: "no" }), "missing");
  assert.equal(status({ observed: "no" }), "missing");
  assert.equal(status({ exercised: "failed", configured: "no" }), "failed");
  assert.equal(status({ configured: "unknown" }), "unverified");
  assert.equal(status({ observed: "unknown" }), "unverified");
  for (const odd of [undefined, null, "skipped", "FAILED", "not run", true])
    for (const key of ["exercised", "observed", "configured"])
      assert.equal(status({ [key]: odd }), "unknown", `${key} ${String(odd)}`);
  assert.equal(status({ note: "x" } as object), "unknown");
  for (const at of [null, NaN, NOW - 1001, NOW + 1]) assert.equal(status({ at }), "stale");
});

const ok = { httpStatus: 200, body: { status: "ok", db: "ok" } };

test("HTTP 200 alone never means ready", () => {
  const a = assess(ok, [], ["DB", "SESSIONS"], NOW);
  assert.deepEqual([a.liveness, a.readiness], ["answers", "unknown"]);
  assert.deepEqual(a.gaps, ["DB: unknown", "SESSIONS: unknown"]);
  assert.equal(assess(ok, [], [], NOW).readiness, "unknown");
  assert.equal(assess(ok, [dep({ exercised: "unknown" })], ["DB"], NOW).readiness, "unknown");
  assert.equal(assess(ok, [dep({ evidenceClass: "synthetic" })], ["DB"], NOW).readiness, "unknown");
  assert.equal(assess(ok, [dep()], ["DB"], NOW).readiness, "ready");
});

test("a health page that says ok over a failed database is not ready", () => {
  const body = { status: "ok", db: "error: synthetic", time: 1 };
  const a = assess({ httpStatus: 200, body }, [dep()], ["DB"], NOW);
  assert.deepEqual([a.liveness, a.readiness], ["answers", "not-ready"]);
  assert.deepEqual(a.gaps, ["health: says ok while a dependency reports an error"]);
  const failed = assess(ok, [dep({ exercised: "failed" })], ["DB"], NOW);
  assert.deepEqual([failed.readiness, failed.gaps], ["not-ready", ["DB: failed"]]);
  assert.equal(assess(null, [dep()], ["DB"], NOW).liveness, "unknown");
  for (const httpStatus of [503, 302, null, NaN])
    assert.equal(assess({ httpStatus, body: null }, [dep()], ["DB"], NOW).readiness, "not-ready");
  assert.equal(assess({ httpStatus: 503, body: null }, [], ["DB"], NOW).liveness, "silent");
  const readiness = (health: unknown) =>
    assess(health === null ? null : { httpStatus: 200, body: health }, [dep()], ["DB"], NOW)
      .readiness;
  assert.equal(readiness(null), "unknown", "nobody asked");
  for (const bad of [
    { status: "error" },
    { status: "degraded" },
    { db: { status: "down" } },
    { status: "ok", db: false },
    { db: "timeout" },
    { db: "unavailable" },
    { status: "ok", degraded: true, error: true },
    { status: "ok", service: { db: "error" } },
    { status: "ok", db: { service: "down", version: "error" } },
    { status: "ok", service: ["error"] },
    { status: "ok", checks: [{ db: "ok" }, { kv: false }] },
  ])
    assert.equal(readiness(bad), "not-ready", JSON.stringify(bad));
  const unclear = [
    ...[
      {},
      [],
      "ok",
      true,
      { time: 1 },
      { status: "ok", checks: {} },
      { status: "ok", checks: [] },
    ],
    ...[
      { status: "ok", readOnly: true },
      { status: "ok", service: "down" },
      { status: "ok", service: "offline" },
      { status: "ok", service: "notReady" },
      { status: "ok", service: "not up" },
      { status: "ok", uptime: false },
      { status: "ok", errors: "ok" },
      { status: "ok", errors: { db: "ok" } },
      { status: "ok", failed: { ready: true } },
      { status: "ok", outage: "up" },
      { status: "ok", not_ready: "ok" },
      { status: "ok", error: false },
    ],
  ];
  for (const odd of ["<html>", { db: "hm" }, { status: "ok", db: null }, { db: 0 }, ...unclear])
    assert.equal(readiness(odd), "unknown", JSON.stringify(odd));
  for (const good of [
    { status: "ok", db: "ok", time: 1, version: "2", service: "notifications" },
    { ok: true, service: { db: "up" }, checks: ["ok", { ready: true }] },
  ])
    assert.equal(readiness(good), "ready", JSON.stringify(good));
});

const CONFIG = `
name = "synthetic" # a comment
flags = ["a", "b#c"]
[vars]
MODE = "development"
[[kv_namespaces]]
binding = "SESSIONS"
id = "x"
[[queues.producers]]
binding = "JOBS"
queue = "jobs"
[[queues.consumers]]
queue = "other"
dead_letter_queue = "other-dlq"
[env.production]
vars = { MODE = "production" }
routes = [
  { pattern = "x.invalid/*", zone_name = "x.invalid" }
]
[env.full.vars]
MODE = "full"
[[env.full.kv_namespaces]]
binding = "SESSIONS"
id = "y"
[[env.full.queues.producers]]
binding = "JOBS"
queue = "jobs"
`;

test("bindings are read per environment and are not inherited", () => {
  const config = parseToml(CONFIG);
  assert.deepEqual([...(declaredNames(config, null) ?? [])], ["SESSIONS", "JOBS", "MODE"]);
  assert.equal(declaredNames(config, "absent"), null);
  assert.equal(declaredNames(config, "constructor"), null);
  const rows = bindingRows("w", config, ["MODE", "SESSIONS", "JOBS"]);
  assert.deepEqual(
    rows.map((r) => [r.environment, r.missing]),
    [
      ["(top level)", []],
      ["production", ["SESSIONS", "JOBS"]],
      ["full", []],
    ],
  );
  const live = new Set<string>(rows.flatMap((r) => [r.observed, r.exercised]));
  assert.deepEqual([...live], ["unknown"]);
});

test("a queue that nobody reads is named, including a dead-letter queue", () => {
  const config = parseToml(CONFIG);
  assert.deepEqual(unreadQueues([config]), ["jobs", "other-dlq"]);
  const named = parseToml('[[env.x.queues.producers]]\nqueue = "only-there"');
  assert.deepEqual(unreadQueues([named]), ["only-there"]);
  const reader = parseToml('[[queues.consumers]]\nqueue = "jobs"');
  assert.deepEqual(unreadQueues([config, reader]), ["other-dlq"]);
});

test("configuration outside the supported subset is an error, not a guess", () => {
  for (const text of [
    "a = 1\na = 2",
    "a = 'x'",
    "a.b = 1",
    "[a",
    "a = [1",
    "a = 1 2",
    'a = """x"""',
    "a = { b = 1, b = 2 }",
    "[a]\nb = 1\n[a]\nc = 1",
    "a = 01",
    "[a..b]",
    "[__proto__]",
    "a = { __proto__ = 1 }",
    "a = 9007199254740993",
  ])
    assert.throws(() => parseToml(text), Error, text);
});

test("required and optional names come from the Env type", () => {
  const text = "export interface Env {\n  DB: D1Database;\n  /** note */\n  KEY?: string;\n}\n";
  assert.deepEqual(requiredNames(text), { required: ["DB"], optional: ["KEY"] });
  assert.equal(requiredNames("no type"), null);
});

test("queue and rollback numbers that are missing stay unknown", () => {
  const q = { oldestAgeMs: 5, deadLetters: 0, consumers: 1, maxAgeMs: 10 };
  assert.equal(queueStatus(q), "flowing");
  assert.equal(queueStatus({ ...q, oldestAgeMs: 11 }), "delayed");
  assert.equal(queueStatus({ ...q, deadLetters: 1 }), "dead-letters");
  assert.equal(queueStatus({ ...q, consumers: 0 }), "no-consumer");
  for (const key of ["oldestAgeMs", "deadLetters", "consumers"])
    for (const odd of [null, undefined, NaN, -1, "0"])
      assert.equal(queueStatus({ ...q, [key]: odd }), "unknown");
  const r = { target: "v1", running: "v1", schemaCompatible: true, readBack: true };
  assert.equal(rollbackStatus(r), "recovered");
  assert.equal(rollbackStatus({ ...r, running: "v2" }), "failed");
  assert.equal(rollbackStatus({ ...r, readBack: false }), "failed");
  assert.equal(rollbackStatus({ ...r, schemaCompatible: null }), "unknown");
  const words = { schemaCompatible: "no", readBack: "no" } as unknown as typeof r;
  assert.equal(rollbackStatus({ ...r, ...words }), "unknown");
});
