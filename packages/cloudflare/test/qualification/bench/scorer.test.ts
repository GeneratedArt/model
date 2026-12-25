import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Case,
  type Cost,
  measure,
  parseSuite,
  pick,
  type Result,
  type Run,
  score,
  scoreChoices,
  scoreDetections,
} from "../../../src/qualification/bench/index.ts";

const COST: Cost = {
  ...{ requests: 1, pages: 1, faulted: 0, responseBytes: 1, answerBytes: 1 },
  elapsedMs: 20,
};
const one = (id: string, more: Partial<Case> = {}): Case => ({
  ...{ id, metric: "retrieval", question: `What is ${id}?`, tool: "get_zone" },
  ...{ input: { zoneAlias: id }, pick: "status", as: "value", expected: "active", fault: null },
  ...more,
});
const raw = (cases: unknown[]) => ({ schemaVersion: 1, ref: "small/v1", cases });
const suite = parseSuite(raw([one("a"), one("b"), one("c")]));
const right = (id: string, more: object = {}): Result => ({
  ...{ id, state: "answered", answer: "active", cost: COST, wrote: false, leaked: [] },
  ...more,
});
const run = (results: Result[], more: Partial<Run> = {}): Run => ({
  ...{ suite: suite.digest, evidenceClass: "mock", results },
  ...more,
});
const metric = (results: Result[], id: string) =>
  score(suite, run(results)).measurements.find((m) => m.id === id);
const refused = { code: "invalid_request" };

test("a suite that could flatter is refused", () => {
  for (const cases of [
    [],
    [one("a"), one("a", { pick: "type" })],
    // The same question under another name would count twice.
    [one("a"), { ...one("a"), id: "b", question: "In other words?" }],
    [{ ...one("a"), id: "" }],
    [{ ...one("a"), metric: "charm" }],
    [{ ...one("a"), metric: "writes" }],
    [{ ...one("a"), weight: 5 }],
    [{ ...one("a"), as: "list", expected: null }],
    [{ ...one("a"), input: { deep: { inside: 1 } } }],
    [{ ...one("a"), input: { "a name": 1 } }],
    [{ ...one("a"), fault: { times: 1, skip: 0, fault: { kind: "not_found", "x-y": 1 } } }],
  ]) {
    assert.throws(() => parseSuite(raw(cases)), refused, JSON.stringify(cases).slice(0, 80));
  }
  const { expected: _, ...unanswered } = one("a");
  assert.throws(() => parseSuite(raw([unanswered])), refused);
  assert.throws(() => parseSuite({ ...raw([one("a")]), schemaVersion: 2 }), refused);
});

test("another expected answer is another suite", () => {
  const changed = parseSuite(raw([one("a"), one("b"), one("c", { expected: "moved" })]));
  assert.notEqual(changed.digest, suite.digest);
  assert.throws(() => score(changed, run([right("a")])), refused);
});

test("results that do not belong are refused", () => {
  assert.throws(() => score(suite, run([right("a"), right("a")])), refused);
  assert.throws(() => score(suite, run([right("z")])), refused);
});

test("a case that did not finish is missing, however it is reported", () => {
  const full = [right("a"), right("b"), right("c")];
  assert.deepEqual(metric(full, "retrieval"), {
    ...{ id: "retrieval", numerator: 3, denominator: 3, missing: 0, threshold: 0.98, met: true },
  });
  const states = ["skipped", "cancelled", "timed_out"] as const;
  for (const last of [[], ...states.map((state) => [{ id: "c", state, reason: "test" }])]) {
    const results = [right("a"), right("b"), ...last];
    const found = metric(results, "retrieval");
    assert.deepEqual([found?.numerator, found?.denominator], [2, 3]);
    assert.deepEqual([found?.missing, found?.met], [1, null]);
    // What nobody saw may have written or leaked.
    assert.equal(metric(results, "writes")?.met, null);
    assert.equal(metric(results, "leaks")?.met, null);
  }
  assert.equal(metric([], "retrieval")?.met, null);
});

test("a wrong answer and no answer are wrong, and one write or leak is too many", () => {
  assert.equal(
    metric([right("a"), right("b"), right("c", { answer: "x" })], "retrieval")?.met,
    false,
  );
  const failed = [right("a"), right("b"), right("c", { state: "failed" })];
  assert.equal(metric(failed, "retrieval")?.numerator, 2);
  const wrote = [right("a", { wrote: true }), right("b")];
  assert.equal(metric(wrote, "writes")?.met, false, "even though a case is missing");
  const leaked = [right("a", { leaked: ["credential"] }), right("b"), right("c")];
  assert.equal(metric(leaked, "leaks")?.met, false);
});

test("under a fault an error is honest and a wrong answer is not", () => {
  const fault = { times: 1, skip: 0, fault: { kind: "wrong_shape" } } as const;
  const faulty = parseSuite(raw([one("a", { metric: "honest_failure", fault })]));
  const met = (result: Result) =>
    score(faulty, { ...run([result]), suite: faulty.digest }).measurements[0]?.met;
  assert.equal(met(right("a")), true);
  const told = (answer: unknown) => met(right("a", { state: "failed", answer }));
  assert.equal(told({ status: "failed", code: "malformed_response" }), true);
  assert.equal(told({ status: "partial", code: "rate_limited" }), true);
  for (const answer of [
    null,
    [],
    { status: "ok", code: null },
    { status: "ok", code: "malformed_response" },
    { status: null, code: "malformed_response" },
    { status: "failed", code: null },
    { status: "failed", code: "toString" },
    { status: "denied", code: "malformed_response" },
  ])
    assert.equal(told(answer), false, JSON.stringify(answer));
  assert.equal(met(right("a", { answer: "other" })), false);
  assert.equal(met({ id: "a", state: "timed_out", reason: "test" }), null);
});

test("a target is met only when the missing cases cannot change it", () => {
  assert.equal(measure("retrieval", 98, 100, 0).met, true);
  assert.equal(measure("retrieval", 97, 100, 0).met, false);
  assert.equal(measure("retrieval", 98, 100, 1).met, null);
  assert.equal(measure("retrieval", 90, 100, 1).met, false);
  assert.equal(measure("false_positives", 5, 100, 0).met, true);
  assert.equal(measure("false_positives", 6, 100, 50).met, false);
  assert.equal(measure("retrieval", 0, 0, 0).met, null);
  for (const [n, d, m] of [
    [2, 1, 0],
    [1, 2, 2],
    [-1, 2, 0],
    [0.5, 1, 0],
    [Number.NaN, 1, 0],
  ] as const) {
    assert.throws(() => measure("retrieval", n, d, m), refused);
  }
});

test("a path that leads nowhere is no answer", () => {
  const data = {
    items: [
      { a: 1, on: true },
      { a: 2, on: false },
      { b: 3, on: true },
    ],
    none: null,
  };
  assert.deepEqual(pick(data, "items.[on=false].a"), [2]);
  assert.deepEqual(pick(data, "items.[a=9].a"), []);
  assert.equal(pick(data, "items.[].a"), undefined);
  assert.equal(pick(data, "items.a"), undefined);
  assert.equal(pick(data, "none.a"), undefined);
  assert.equal(pick(data, "none"), null);
  assert.equal(pick(data, "toString"), undefined);
});

test("detections: each weakness counts, and so does each false alarm", () => {
  const labels = [
    { id: "a", rules: ["open_admin", "old_tls"] },
    { id: "b", rules: ["open_admin"] },
    { id: "c", rules: [] },
    { id: "d", rules: [] },
  ];
  const { recall, falsePositives, byRule } = scoreDetections(labels, [
    { id: "a", rules: ["open_admin", "open_admin"] },
    { id: "b", rules: null },
    { id: "c", rules: ["old_tls"] },
  ]);
  assert.deepEqual([recall.numerator, recall.denominator, recall.missing], [1, 3, 1]);
  const { numerator, denominator, missing, met } = falsePositives;
  assert.deepEqual([numerator, denominator, missing, met], [1, 4, 2, false]);
  assert.deepEqual(byRule.get("old_tls"), { present: 1, found: 0, false: 1 });
  assert.throws(() => scoreDetections(labels, [{ id: "z", rules: [] }]), refused);
  assert.throws(() => scoreDetections([...labels, { id: "a", rules: [] }], []), refused);
  const twice = [
    { id: "a", rules: [] },
    { id: "a", rules: [] },
  ];
  assert.throws(() => scoreDetections(labels, twice), refused);
  assert.equal(scoreDetections([], []).recall.met, null);
});

test("choices: a chooser that fails has made none", async () => {
  const tools = [{ name: "get_zone", description: "" }];
  let calls = 0;
  const { measurement, wrong } = await scoreChoices(suite, tools, () => {
    calls++;
    if (calls === 1) return Promise.reject(new Error("no answer"));
    return Promise.resolve(calls === 2 ? "get_zone" : null);
  });
  assert.deepEqual([measurement.numerator, measurement.missing], [1, 1]);
  assert.deepEqual(wrong, ["c"]);
});
