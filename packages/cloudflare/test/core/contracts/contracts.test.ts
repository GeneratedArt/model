import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalFor,
  compileSchema,
  ConnectorError,
  createContext,
  CursorSealer,
  ERROR_CODES,
  ERROR_STATUS,
  fail,
  isAlias,
  outcomeSchema,
  parseDescriptor,
  parseOutcome,
  parseResourceRef,
  partial,
  refKey,
  requireContext,
  RISKS,
  succeed,
  type ErrorCode,
  type OperationDescriptor,
  type Outcome,
} from "@generatedart/cloudflare";
import {
  FixtureDirectory,
  fixtureContext,
  fixtureProvenance,
  fixtureRef,
} from "@generatedart/cloudflare/core/fixtures";

const refuses = (code: ErrorCode, run: () => unknown, reason?: RegExp) => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ConnectorError, String(error));
    assert.equal(error.code, code);
    if (reason !== undefined) assert.match(error.reason, reason);
    return true;
  });
};

const list: OperationDescriptor = {
  id: "queues.list",
  version: 1,
  transport: "rest",
  method: "GET",
  path: "/accounts/{account_id}/queues",
  scope: "account",
  targetKind: null,
  risk: "READ",
  dataClass: "metadata",
  pagination: { mode: "page", maxPageSize: 100 },
  permissionCandidates: ["Queues Read"],
  entitlement: null,
  sourceRevision: "a".repeat(40),
  disabledReason: null,
};

void test("a context comes only from the host", () => {
  const context = fixtureContext();
  assert.equal(requireContext(context), context);
  assert.ok(Object.isFrozen(context));
  refuses("policy_denied", () => requireContext({ ...context }));
  refuses("policy_denied", () => requireContext(JSON.parse(JSON.stringify(context))));
  refuses("policy_denied", () => requireContext(null));
});

void test("a context with a wrong, missing or extra field is refused", () => {
  const good = { ...fixtureContext() };
  for (const change of [
    { projectKey: "Atlas" },
    { projectKey: "../atlas" },
    { principalId: "" },
    { environment: "staging" },
    { requestId: "short" },
    { deadline: "2026-02-30T00:00:00.000Z" },
    { deadline: "tomorrow" },
    { role: "owner" },
    { projectKey: undefined },
  ]) {
    refuses("invalid_request", () => createContext({ ...good, ...change } as never));
  }
});

void test("two projects use the same types without sharing anything", () => {
  const projects = ["atlas", "borealis"].map((projectKey) => fixtureContext({ projectKey }));
  const ref = parseResourceRef(fixtureRef());
  const sealer = new CursorSealer();
  const [a, b] = projects.map((context) => ({
    context,
    operationId: list.id,
    query: { target: refKey(ref) },
    revision: "grant-1",
  }));
  assert.ok(a && b);
  const cursor = sealer.seal(a, "page-2", 0);
  assert.equal(sealer.open(a, cursor, 1), "page-2");
  refuses("cursor_invalid", () => sealer.open(b, cursor, 1));
});

void test("a reference round-trips and refuses anything else", () => {
  const ref = fixtureRef();
  assert.deepEqual(parseResourceRef(JSON.parse(JSON.stringify(ref))), ref);
  for (const change of [
    { alias: "API" },
    { alias: "a/b" },
    { alias: "a%2fb" },
    { alias: "" },
    { alias: "a".repeat(64) },
    { alias: "a".repeat(32) },
    { scopeAlias: "f47ac10b-58cc-4372-a567-0e02b2c3d479" },
    { kind: "bucket" },
    { environment: "Production" },
    { providerId: "x" },
  ]) {
    refuses("invalid_request", () => parseResourceRef({ ...ref, ...change }));
  }
  refuses("invalid_request", () => parseResourceRef([ref]));
  assert.ok(isAlias("render-queue_2"));
});

void test("the same alias in another scope, environment or kind is another resource", () => {
  const keys = [
    fixtureRef(),
    fixtureRef({ scopeAlias: "other" }),
    fixtureRef({ environment: "production" }),
    fixtureRef({ kind: "queue" }),
  ].map(refKey);
  assert.equal(new Set(keys).size, 4);
});

void test("a descriptor round-trips and its fields must agree", () => {
  assert.deepEqual(parseDescriptor(JSON.parse(JSON.stringify(list))), list);
  const local = {
    ...{ ...list, transport: "local", method: null, path: null, sourceRevision: null },
    ...{ scope: "none", permissionCandidates: [], risk: "PLAN" },
  };
  assert.deepEqual(parseDescriptor(local), local);
  for (const [change, reason] of [
    [{ method: "PUT" }, /changes something/],
    [{ method: "DELETE", risk: "HIGH" }, /deletion is destructive/],
    [{ dataClass: "secret", risk: "DEV_WRITE" }, /secrets/],
    [{ permissionCandidates: [] }, /stays disabled/],
    [{ sourceRevision: null }, /sourceRevision/],
    [{ sourceRevision: "main" }, /./],
    [{ method: null }, /method/],
    [{ path: null }, /path/],
    [{ id: "Queues List" }, /pattern/],
    [{ version: 0 }, /minimum/],
    [{ risk: "ADMIN" }, /enum/],
    [{ url: "https://example.test" }, /additionalProperties/],
    [{ pagination: { mode: "page", maxPageSize: 100, all: true } }, /additionalProperties/],
  ] as const) {
    refuses("invalid_request", () => parseDescriptor({ ...list, ...change }), reason);
  }
  refuses("invalid_request", () => parseDescriptor({ ...local, risk: "HIGH" }), /changes nothing/);
  // A read that the provider wants as POST is allowed when it is declared as one.
  assert.equal(parseDescriptor({ ...list, method: "POST" }).risk, "READ");
});

void test("only reading and planning need no approval", () => {
  assert.deepEqual(RISKS.map(approvalFor), ["none", "none", "operator", "owner", "owner"]);
});

const data = {
  type: "object",
  additionalProperties: false,
  required: ["n"],
  properties: { n: { type: "integer" } },
};
const check = compileSchema<Outcome<{ n: number }>>(outcomeSchema(data), "malformed_response");
const parse = (value: unknown) => parseOutcome(JSON.parse(JSON.stringify(value)), check);

void test("every status round-trips", () => {
  const provenance = fixtureProvenance(list);
  const missing = { complete: false, items: 1, pages: 1, missing: ["page limit"] };
  const outcomes = [
    succeed({ n: 1 }, provenance, "next"),
    partial({ n: 1 }, { ...provenance, coverage: missing }, "stopped at the page limit"),
    ...ERROR_CODES.filter((code) => code !== "incomplete").map((code) =>
      fail(new ConnectorError(code, "rule"), provenance),
    ),
  ];
  for (const outcome of outcomes) assert.deepEqual(parse(outcome), outcome);
  assert.deepEqual(new Set(outcomes.map(({ status }) => status)).size, 6);
});

void test("an outcome cannot hide what is missing", () => {
  const provenance = fixtureProvenance(list);
  const coverage = { complete: false, items: null, pages: null, missing: ["x"] };
  assert.throws(() => succeed({ n: 1 }, { ...provenance, coverage }), /partial, not ok/);
  assert.throws(() => partial({ n: 1 }, provenance, "rule"), /says what is missing/);
  const ok = succeed({ n: 1 }, provenance);
  const denied = fail(new ConnectorError("forbidden", "rule"), provenance);
  for (const broken of [
    { ...ok, contractVersion: 2 },
    { ...ok, data: { n: 1, token: "x" } },
    { ...ok, extra: 1 },
    { ...ok, provenance: { ...provenance, coverage } },
    { ...ok, provenance: { ...provenance, observedAt: "now" } },
    { ...ok, provenance: { ...provenance, evidenceClass: "live" } },
    { ...ok, provenance: { ...provenance, coverage: { ...coverage, missing: [] } } },
    { ...ok, provenance: { ...provenance, coverage: { ...coverage, complete: true } } },
    { ...denied, status: "failed" },
    { ...denied, data: { n: 0 } },
    { ...denied, nextCursor: "x" },
  ]) {
    refuses("malformed_response", () => parse(broken));
  }
});

void test("an unexpected error is reported without its text", () => {
  const outcome = fail(new Error("token abc at https://example.test"), fixtureProvenance(list));
  assert.equal(outcome.error?.code, "internal_error");
  assert.ok(!JSON.stringify(outcome).includes("abc"));
});

void test("an uncertain change is unknown and must be read back first", () => {
  assert.equal(ERROR_STATUS.mutation_uncertain, "unknown");
  assert.deepEqual(
    ERROR_CODES.filter((code) => (ERROR_STATUS[code] as string) === "unknown"),
    ["mutation_uncertain"],
  );
  const outcome = fail(new ConnectorError("mutation_uncertain", "rule"), fixtureProvenance(list));
  assert.equal(outcome.error?.retry, "after_reading");
});

void test("a schema with an open object does not compile", () => {
  const open = { type: "object", properties: { a: { type: "string" } } };
  for (const schema of [
    open,
    { type: "array", items: open },
    { oneOf: [{ type: "null" }, open] },
    { type: "object", additionalProperties: false, properties: { a: open } },
    { type: "object", additionalProperties: open },
    { type: ["object", "null"], properties: {} },
  ]) {
    assert.throws(() => compileSchema(schema), /open at/);
  }
  for (const schema of [
    ...[{ if: open }, { not: open }, { then: open }, { patternProperties: { a: open } }],
    { type: "array", contains: open },
  ]) {
    assert.throws(() => compileSchema(schema), /is not supported at/);
  }
});

void test("errors do not repeat input", () => {
  const checkMap = compileSchema({
    type: "object",
    additionalProperties: { type: "integer" },
  });
  const inspect = (value: unknown) => {
    try {
      checkMap(value);
    } catch (error) {
      return (error as Error).message;
    }
    return assert.fail("accepted");
  };
  assert.ok(!inspect({ "secret-name!": "secret-value" }).includes("secret"));
  assert.match(inspect({ huge: "x".repeat(1_100_000) }), /too large/);
  assert.match(inspect({ a: Number.NaN }), /not plain JSON/);
  assert.match(inspect({ a: new Date(0) }), /not plain JSON/);
});

void test("a cursor opens only for the same request, while it is fresh and intact", () => {
  const sealer = new CursorSealer({ lifetimeMs: 1000 });
  const context = fixtureContext();
  const binding = { context, operationId: "queues.list", query: { limit: 10 }, revision: "g1" };
  const cursor = sealer.seal(binding, "provider-token-0123", 0);
  assert.ok(!Buffer.from(cursor, "base64url").includes("provider-token"));
  // A later request of the same caller continues the list.
  const later = { ...binding, context: fixtureContext({ requestId: "req_fixture_02" }) };
  assert.equal(sealer.open(later, cursor, 999), "provider-token-0123");
  refuses("cursor_invalid", () => sealer.open(binding, cursor, 1000), /expired/);
  for (const other of [
    { ...binding, context: fixtureContext({ principalId: "agent:other" }) },
    { ...binding, context: fixtureContext({ environment: "production" }) },
    { ...binding, operationId: "queues.get" },
    { ...binding, query: { limit: 11 } },
    { ...binding, revision: "g2" },
  ]) {
    refuses("cursor_invalid", () => sealer.open(other, cursor, 1));
  }
  const flipped = (cursor.startsWith("A") ? "B" : "A") + cursor.slice(1);
  for (const broken of ["", "x", flipped, cursor.slice(0, -4), `${cursor}=`, "A".repeat(9000)]) {
    refuses("cursor_invalid", () => sealer.open(binding, broken, 1));
  }
  refuses("cursor_invalid", () => new CursorSealer().open(binding, cursor, 1));
});

void test("the fixture grant lists and names only what the caller holds", () => {
  const hex = (n: number) => n.toString(16).padStart(32, "0");
  const account = fixtureRef({ kind: "account", alias: "main" });
  const zone = fixtureRef({ kind: "zone", alias: "site", scopeAlias: "site" });
  const jobs = fixtureRef({ kind: "queue", alias: "jobs" });
  const dead = fixtureRef({ kind: "queue", alias: "dead" });
  const away = fixtureRef({ kind: "queue", alias: "away", scopeAlias: "other" });
  const media = fixtureRef({ kind: "r2_bucket", alias: "media" });
  const directory = new FixtureDirectory()
    .add("atlas", account, "account_id", hex(1))
    .add("atlas", zone, "zone_id", hex(2), account, "example.com")
    .add("atlas", jobs, "queue_id", hex(3), null, "ga-jobs")
    .add("atlas", { ...jobs, environment: "preview" }, "queue_id", hex(4), null, "ga-jobs")
    .add("atlas", away, "queue_id", hex(5), null, "ga-away")
    .add("borealis", dead, "queue_id", hex(6), null, "ga-dead")
    .add("atlas", media, "bucket_name", "ga-media");
  const context = fixtureContext();
  assert.deepEqual(directory.granted(context, "queue", null), [jobs, away]);
  assert.deepEqual(directory.granted(context, "queue", "main"), [jobs]);
  assert.deepEqual(directory.granted(context, "zone", "main"), [zone]);
  assert.deepEqual(directory.granted(context, "zone", "site"), [zone]);
  const twin = fixtureRef({ kind: "zone", alias: "main", scopeAlias: "main" });
  const shared = new FixtureDirectory()
    .add("atlas", zone, "zone_id", hex(2), account)
    .add("atlas", twin, "zone_id", hex(8), fixtureRef({ kind: "account", alias: "other" }));
  assert.deepEqual(shared.granted(context, "zone", "main"), [zone, twin]);
  assert.deepEqual(directory.granted(context, "worker", null), []);

  assert.deepEqual(directory.aliasOfName(context, "queue", "main", "ga-jobs"), jobs);
  assert.deepEqual(directory.aliasOfName(context, "r2_bucket", "main", "ga-media"), media);
  assert.deepEqual(directory.aliasOfName(context, "zone", "main", "example.com"), zone);
  for (const name of ["ga-away", "ga-dead", hex(3)]) {
    assert.equal(directory.aliasOfName(context, "queue", "main", name), null, name);
  }
  // Not granted and not known are different answers.
  directory.add("atlas", dead, "queue_id", hex(7));
  for (const name of ["ga-dead", hex(7)]) {
    refuses("operation_disabled", () => directory.aliasOfName(context, "queue", "main", name));
  }
  assert.deepEqual(directory.aliasOfName(context, "queue", "main", "ga-jobs"), jobs);
  directory.add("atlas", dead, "queue_id", hex(7), null, "ga-jobs");
  refuses("operation_disabled", () => directory.aliasOfName(context, "queue", "main", "ga-jobs"));
});

void test("validation returns the observed JSON snapshot instead of a later accessor value", () => {
  let reads = 0;
  const checkAlias = compileSchema<{ alias: string }>({
    type: "object",
    additionalProperties: false,
    required: ["alias"],
    properties: { alias: { const: "main" } },
  });
  const result = checkAlias({
    get alias() {
      return ++reads === 1 ? "main" : "another-value";
    },
  });
  assert.equal(result.alias, "main");
  assert.equal(reads, 1);
});

void test("validation preserves field order and detaches nested records", () => {
  const checkMap = compileSchema<Record<string, unknown>>({
    type: "object",
    additionalProperties: true,
  });
  const input = { project: { kind: "zone", alias: "main" }, account: "first" };
  const result = checkMap(input);
  assert.equal(JSON.stringify(result), JSON.stringify(input));
  input.project.alias = "another-value";
  assert.deepEqual(result["project"], { kind: "zone", alias: "main" });
  assert.throws(() => checkMap({ date: new Date(0) }), /not plain JSON/);
});
