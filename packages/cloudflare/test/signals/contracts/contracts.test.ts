import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConnectorError } from "@generatedart/cloudflare";
import {
  freshness,
  Reader,
  fromReceipt,
  incidentFingerprint,
  parseChange,
  parseIncident,
  parseSignal,
  parseWindow,
  reconcile,
  relateChanges,
  signalOperation,
  splitWindow,
  toMs,
  total,
  windowOf,
  type Change,
  type Incident,
} from "@generatedart/cloudflare/signals/contracts";
import { context, MIN, NOW, ports, receipt, run, sample } from "./provider.ts";

const refuses = (run: () => unknown, reason: RegExp, code = "invalid_request") => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ConnectorError, String(error));
    assert.equal(error.code, code);
    assert.match(error.reason, reason);
    return true;
  });
};
const hour = { start: "2026-01-10T11:00:00.000Z", end: "2026-01-10T12:00:00.000Z" };

const scope = {
  project: "atlas",
  environment: "development",
  alias: "pages",
  kind: "build",
} as const;

void test("a window is half-open, in UTC and on bucket boundaries", () => {
  const rules = { maxMs: 60 * MIN, alignMs: MIN };
  assert.deepEqual(parseWindow(hour, rules), hour);
  for (const [window, reason] of [
    [{ ...hour, end: hour.start }, /not after/],
    [{ start: hour.end, end: hour.start }, /not after/],
    [{ ...hour, end: "2026-01-10T12:01:00.000Z" }, /too long/],
    [{ ...hour, start: "2026-01-10T11:00:00.001Z" }, /boundary/],
    [{ ...hour, end: "2026-01-10T13:00:00.000+01:00" }, /UTC/],
    [{ ...hour, start: "2026-02-30T11:00:00.000Z" }, /UTC/],
    [{ ...hour, zone: "x" }, /additional/],
    [{ start: hour.start }, /required/],
  ] as const) {
    refuses(() => parseWindow(window, rules), reason);
  }
  const parts = splitWindow(hour, 25 * MIN);
  assert.deepEqual(
    parts.map(({ start, end }) => (toMs(end) - toMs(start)) / MIN),
    [25, 25, 10],
  );
  assert.equal(parts[1]?.start, parts[0]?.end);
  assert.throws(() => splitWindow(hour, 0), RangeError);
});

void test("zero, missing and partial are three different things", () => {
  const zero = parseSignal(sample());
  const missing = parseSignal(
    sample({ value: null, coverage: { state: "none", reason: "no_rows" } }),
  );
  const partial = parseSignal(sample({ coverage: { state: "partial", reason: "truncated" } }));
  assert.deepEqual([zero.value, missing.value, partial.value], [0, null, 0]);
  refuses(() => parseSignal(sample({ value: null })), /\/value/);
  refuses(() => parseSignal(sample({ coverage: { state: "none", reason: "no_rows" } })), /\/value/);
  refuses(
    () => parseSignal(sample({ coverage: { state: "partial", reason: null } })),
    /coverage\/reason/,
  );
  refuses(
    () => parseSignal(sample({ coverage: { state: "complete", reason: "denied" } })),
    /coverage\/reason/,
  );
});

void test("a signal with a wrong field is refused without repeating it", () => {
  for (const [fields, reason] of [
    [{ unit: "bytes" }, /./],
    [{ unit: "messages" }, /not the unit/],
    [{ kind: "queue.mood" }, /enum/],
    [{ value: -1 }, /below zero/],
    [{ value: 1.5 }, /whole/],
    [{ scopeAlias: "e".repeat(32) }, /provider ID/],
    [{ windowEnd: "2026-01-10T11:00:00.000Z" }, /not after/],
    [{ observedAt: "2026-01-10T11:00:30.000Z" }, /had not ended/],
    [{ observedAt: "yesterday" }, /instant/],
    [{ receiptRef: "https://example.test/log" }, /pattern/],
    [{ origin: "guess" }, /enum/],
    [{ sampling: { method: "none", interval: 10 } }, /unsampled/],
    [{ sampling: { method: "adaptive", interval: 0.5 } }, /minimum/],
    [{ note: "secret-value" }, /additional/],
  ] as const) {
    refuses(() => parseSignal({ ...sample(), ...fields }), reason);
  }
  assert.equal(
    parseSignal(sample({ kind: "cost.metered", unit: "nano_usd", value: -5 })).value,
    -5,
  );
});

void test("age counts from the end of the window and not from the reading", () => {
  const old = sample({ observedAt: "2026-01-10T12:00:00.000Z" });
  assert.equal(freshness(old, NOW, 59 * MIN), "fresh");
  assert.equal(freshness(old, NOW, 58 * MIN), "stale");
  const ahead = sample({ observedAt: "2026-01-10T12:01:00.001Z" });
  assert.equal(freshness(ahead, NOW, 60 * MIN), "from_future");
});

void test("the same readings in any order give the same signals", () => {
  const signals = [...run([1, 2, null, 0]), ...run([5], { scopeAlias: "other" })];
  const expected = reconcile(signals);
  assert.equal(expected.length, 5);
  assert.deepEqual(reconcile([...signals].reverse()), expected);
  assert.deepEqual(reconcile([...signals, ...signals]), expected);
});

void test("two readings that disagree are a conflict, unless the provider sampled", () => {
  const exact = { sampling: { method: "none", interval: 1 } } as const;
  const [conflict] = reconcile([sample({ ...exact, value: 1 }), sample({ ...exact, value: 2 })]);
  assert.deepEqual(conflict?.coverage, { state: "none", reason: "conflict" });
  assert.equal(conflict.value, null);
  // A conflict stays one, whatever is added to it.
  const [again] = reconcile([conflict, sample({ ...exact, value: 2 })]);
  assert.equal(again?.coverage.reason, "conflict");
  const later = sample({ value: 2, observedAt: "2026-01-10T11:40:00.000Z" });
  const [varied] = reconcile([later, sample({ value: 1 })]);
  assert.deepEqual([varied?.value, varied?.coverage.reason], [2, "sampled_variation"]);
  const cut = sample({ value: 9, coverage: { state: "partial", reason: "truncated" } });
  const [whole] = reconcile([cut, sample({ value: 3 })]);
  assert.deepEqual([whole?.value, whole?.coverage.state], [3, "complete"]);
});

void test("a total with a hole is partial and one with nothing has no value", () => {
  const window = windowOf(toMs(hour.start), toMs(hour.start) + 3 * MIN);
  const kind = "queue.dead_lettered";
  assert.deepEqual(total(run([1, 0, 2]), kind, window), {
    value: 3,
    coverage: { state: "complete", reason: null },
  });
  for (const signals of [run([1, null, 2]), [run([1, 0, 2])[0], run([1, 0, 2])[2]]]) {
    assert.deepEqual(total(signals as never, kind, window), {
      value: 3,
      coverage: { state: "partial", reason: "no_rows" },
    });
  }
  assert.equal(total(run([1, 2]), kind, window).coverage.state, "partial");
  assert.deepEqual(total([], kind, window), {
    value: null,
    coverage: { state: "none", reason: "no_rows" },
  });
  assert.throws(() => total(run([1, 1, 1, 1]), kind, window), /leave the window/);
  assert.throws(() => total([...run([1]), ...run([1])], kind, window), /overlap/);
  assert.throws(() => total([], "queue.lag", window), /does not add up/);
  const mixed = [...run([1]), ...run([null, 1], { origin: "local_estimate" }).slice(1)];
  assert.throws(() => total(mixed, kind, window), /origins/);
});

void test("a CI receipt gives a failure count and a change, or says that it is inconclusive", () => {
  const good = fromReceipt(receipt(), scope);
  assert.deepEqual([good.signal.value, good.change.status], [0, "succeeded"]);
  const failed = receipt({ outcome: "fail", reasonCode: "check_failed" });
  const bad = fromReceipt(failed, scope);
  assert.deepEqual(
    [bad.signal.value, bad.change.status, bad.change.log],
    [1, "failed", "unavailable"],
  );
  assert.equal(bad.signal.origin, "ci_receipt");
  assert.equal(bad.change.revision, "1".repeat(40));
  for (const outcome of ["missing", "incomplete", "skip", "timeout", "advisory"] as const) {
    const { signal, change } = fromReceipt(receipt({ outcome, reasonCode: "fixture" }), scope);
    assert.deepEqual(
      [signal.value, signal.coverage.reason, change.status],
      [null, "inconclusive", "unknown"],
    );
  }
  const log = { name: "build-log.txt", digest: `sha256:${"0".repeat(64)}`, byteLength: 1 };
  assert.equal(fromReceipt(receipt({ artifacts: [log] }), scope).change.log, "available");
  refuses(() => fromReceipt(receipt({ project: "borealis" }), scope), /project/, "policy_denied");
  refuses(() => fromReceipt({ ...receipt(), attempt: 2 }, scope), /valid receipt/);
  refuses(() => fromReceipt({}, scope), /valid receipt/);
});

const change = (at: string, fields: Partial<Change> = {}): Change =>
  parseChange({
    version: 1,
    project: "atlas",
    environment: "development",
    kind: "deployment",
    alias: "render",
    revision: "2".repeat(40),
    at,
    status: "succeeded",
    log: "unknown",
    receiptRef: "rcp_fixture-deploy",
    evidenceClass: "synthetic",
    ...fields,
  });

void test("a change is ordered against the first bad window, allowing for clock skew", () => {
  const onset = { start: "2026-01-10T11:00:00.000Z", end: "2026-01-10T11:01:00.000Z" };
  const rules = { lookbackMs: 60 * MIN, skewMs: 2 * MIN };
  const relation = (at: string) => relateChanges(onset, [change(at)], rules)[0]?.relation;
  assert.equal(relation("2026-01-10T10:57:59.999Z"), "before");
  assert.equal(relation("2026-01-10T10:58:00.000Z"), "order_unknown");
  assert.equal(relation("2026-01-10T11:00:30.000Z"), "order_unknown");
  assert.equal(relation("2026-01-10T11:03:00.000Z"), "order_unknown");
  assert.equal(relation("2026-01-10T11:03:00.001Z"), "after");
  assert.equal(relation("2026-01-10T09:59:59.999Z"), undefined);
  const list = [change("2026-01-10T10:30:00.000Z"), change("2026-01-10T10:50:00.000Z")];
  const sorted = relateChanges(onset, list, rules);
  assert.deepEqual(relateChanges(onset, [...list].reverse(), rules), sorted);
  assert.equal(sorted[0]?.change.at, "2026-01-10T10:50:00.000Z");
  refuses(() => change("soon"), /instant/);
  refuses(() => change(hour.start, { revision: "main" }), /pattern/);
});

const identity = {
  project: "atlas",
  environment: "development",
  condition: "queue_dead_letters",
  scopeAlias: "main",
  affectedAliases: ["render", "previews"],
  firstSeen: hour.start,
} as const;
const incident: Incident = {
  ...identity,
  version: 1,
  fingerprint: incidentFingerprint(identity),
  lastSeen: hour.end,
  status: "open",
  signals: [`sha256:${"0".repeat(64)}`],
  hypotheses: [],
  revivedFrom: null,
  evidenceClass: "synthetic",
};

void test("a fingerprint covers identity and nothing that changes later", () => {
  assert.deepEqual(parseIncident(incident), incident);
  assert.ok(
    parseIncident({ ...incident, lastSeen: "2026-01-10T13:00:00.000Z", status: "recovered" }),
  );
  const swapped = { ...identity, affectedAliases: ["previews", "render"] };
  assert.equal(incidentFingerprint(swapped), incident.fingerprint);
  for (const other of [
    { project: "borealis" },
    { environment: "production" as const },
    { condition: "queue_delay" },
    { affectedAliases: ["render"] },
    { scopeAlias: "side" },
    { firstSeen: hour.end },
  ]) {
    refuses(() => parseIncident({ ...incident, ...other }), /fingerprint/);
  }
});

void test("an incident cannot claim a cause or confidence without evidence", () => {
  const hypothesis = {
    id: "example",
    statement: "Example.",
    confidence: "high",
    causeEstablished: false,
    supporting: ["a"],
    contradicting: [],
    missing: [],
  } as const;
  const withOne = (fields: object) =>
    parseIncident({ ...incident, hypotheses: [{ ...hypothesis, ...fields }] });
  assert.ok(withOne({}));
  refuses(() => withOne({ causeEstablished: true }), /const/);
  refuses(() => withOne({ confidence: "certain" }), /enum/);
  refuses(() => withOne({ supporting: [] }), /without support/);
  refuses(() => withOne({ missing: ["b"] }), /open questions/);
  refuses(() => withOne({ contradicting: ["b"] }), /open questions/);
  refuses(() => parseIncident({ ...incident, lastSeen: "2026-01-10T10:00:00.000Z" }), /before/);
});

void test("every signal operation is a read that starts disabled", () => {
  const { descriptor } = signalOperation(
    {
      ...{ id: "signals.example.get", transport: "rest", method: "GET", path: "/accounts" },
      ...{ scope: "account", targetKind: null, permissionCandidates: [] },
    },
    "absent",
    "example",
  );
  assert.equal(descriptor.risk, "READ");
  assert.ok(descriptor.disabledReason);
});

void test("a complete reading beats a newer partial one, and exact ones have an interval of one", () => {
  const newer = {
    value: 9,
    observedAt: "2026-01-10T11:50:00.000Z",
    coverage: { state: "partial", reason: "truncated" },
  } as const;
  assert.equal(reconcile([sample(newer), sample({ value: 3 })])[0]?.value, 3);
  const reason = (interval: number) => {
    const sampling = { method: "adaptive", interval } as const;
    const pair = [sample({ sampling, value: 1 }), sample({ sampling, value: 2 })];
    return reconcile(pair)[0]?.coverage.reason;
  };
  assert.deepEqual([reason(1), reason(10)], ["conflict", "sampled_variation"]);
  const mixed = reconcile([
    ...run([1], { scopeAlias: "zzz" }),
    ...run([1, 1], { scopeAlias: "aaa" }),
  ]);
  assert.deepEqual(
    mixed.map((s) => [s.windowStart.slice(14, 16), s.scopeAlias]),
    [
      ["00", "aaa"],
      ["00", "zzz"],
      ["01", "aaa"],
    ],
  );
});

void test("both ends of a window are on a boundary", () => {
  const end = "2026-01-10T11:30:30.000Z";
  refuses(() => parseWindow({ ...hour, end }, { maxMs: 60 * MIN, alignMs: MIN }), /boundary/);
  assert.throws(() => splitWindow(hour, 0.5), RangeError);
});

void test("another kind of record is not a receipt", () => {
  const { digest: _, ...fields } = receipt();
  refuses(() => fromReceipt({ ...fields, schema: "Decision" }, scope), /valid receipt/);
  const golden = readFileSync(
    new URL("../../../../contracts/fixtures/valid/golden.jsonl", import.meta.url),
    "utf8",
  );
  const records = golden.trim().split("\n");
  const others = records.map((line) => JSON.parse(line) as { schema: string });
  const [other] = others.filter(({ schema }) => schema !== "Receipt");
  refuses(() => fromReceipt(other, scope), /valid receipt/);
});

void test("low confidence needs no support and medium may leave questions", () => {
  const base = { id: "example", statement: "Example.", causeEstablished: false } as const;
  const list = [
    { ...base, confidence: "low", supporting: [], contradicting: ["a"], missing: [] },
    {
      ...base,
      id: "second",
      confidence: "medium",
      supporting: ["a"],
      contradicting: [],
      missing: ["b"],
    },
  ];
  assert.equal(parseIncident({ ...incident, hypotheses: list }).hypotheses.length, 2);
});

void test("a signal read rejects a different operation and an answer past its deadline", async () => {
  const operationId = "queues.metrics.get";
  const target = {
    kind: "queue",
    alias: "previews",
    scopeAlias: "main",
    environment: "development",
  } as const;
  const call = { operationId, target };
  const decode = () => {
    throw new Error("untrusted measurement reached the decoder");
  };
  const config = { operationId: "signals.query_queue_metrics", maxCalls: 1 };
  const wrong = ports({ "health_checks.list": () => [42] });
  const reader = new Reader(
    {
      ...wrong,
      client: {
        read: (ctx) => wrong.client.read(ctx, { ...call, operationId: "health_checks.list" }),
      },
    },
    context(),
    config,
  );
  const mismatched = await reader.read(call, decode);
  assert.equal(mismatched.gap, "malformed");
  assert.equal(reader.failFirst().provenance.providerRequestId, null);
  assert.equal(reader.failFirst().provenance.requests, 1);

  const late = ports({ [operationId]: () => [42] });
  late.client.latencyMs = 61_000;
  const delayed = new Reader(late, context(), config);
  const expired = await delayed.read(call, decode);
  assert.equal(expired.gap, "deadline_exceeded");
  assert.equal(delayed.failFirst().error?.code, "deadline_exceeded");
});
