import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { ConnectorError } from "../../../src/core/contracts/index.ts";
import {
  evaluateGate,
  gateDigestOf,
  GATES,
  type Metric,
  type Phase,
  PHASES,
  type Scorecard,
  scorecardDigest,
} from "../../../src/supervision/autonomy/index.ts";
import { OWNER, REVISIONS } from "../../../src/supervision/autonomy/synthetic.ts";

const revision = "a".repeat(40);
const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const until = "2026-02-01T00:00:00.000Z";
type Card = ReturnType<typeof card>;

/** What the host knows. Everything is in order unless a test says otherwise. */
const factsFor = (phase: Phase, about: Card, cases: Record<string, number> = {}) => ({
  current: { ...REVISIONS, revision },
  preparedBy: "agent:builder",
  suite: {
    digest: sha256("suite"),
    cases: { ...Object.fromEntries(GATES[phase].needs.map((n) => [n.id, n.cases])), ...cases },
  },
  review: { by: "human:reviewer", subject: about.digest, expiresAt: until },
  owner: { by: OWNER, subject: gateDigestOf(phase, about), expiresAt: until },
  now: NOW,
});
const evaluate = (phase: Phase, about: Card, more: Partial<ReturnType<typeof factsFor>> = {}) =>
  evaluateGate(phase, about, { ...factsFor(phase, about), ...more });

/** A made-up card that meets a gate exactly. It is no evidence of anything. */
function card(phase: Phase, change: (draft: Record<string, unknown>) => void = () => undefined) {
  const { evidence, needs } = GATES[phase];
  const metrics = needs.map(({ id, cases, least, most }): Metric => {
    const share = least ?? most ?? 0;
    const numerator = least === undefined ? Math.floor(share * cases) : Math.ceil(share * cases);
    return { id, numerator, denominator: cases, missing: 0, threshold: share, met: true };
  });
  const draft = {
    ...{ schemaVersion: 1, evidenceClass: evidence, revision, ...REVISIONS },
    suite: { ref: "synthetic", digest: sha256("suite"), cases: 100 },
    ...{ metrics, unmeasured: [] as string[], reviewer: null },
  };
  change(draft);
  return { ...draft, digest: scorecardDigest(draft as unknown as Scorecard) };
}
const metricsOf = (draft: Record<string, unknown>) => draft["metrics"] as Record<string, unknown>[];

test("a gate is met at its exact numbers and not one below", () => {
  for (const phase of PHASES) {
    assert.deepEqual(evaluate(phase, card(phase)), {
      ...{ phase, state: "eligible", reasons: [] },
    });
    for (const [index, need] of GATES[phase].needs.entries()) {
      const worse = card(phase, (d) => {
        const metric = metricsOf(d)[index]!;
        metric["numerator"] = Number(metric["numerator"]) + (need.least === undefined ? 1 : -1);
      });
      const reason = `${need.least === undefined ? "above" : "below"}_${need.id}`;
      assert.deepEqual(evaluate(phase, worse), {
        ...{ phase, state: "not_met", reasons: [reason] },
      });
      const fewer = card(phase, (d) => {
        Object.assign(metricsOf(d)[index]!, { numerator: 0, denominator: need.cases - 1 });
      });
      const { suite } = factsFor(phase, fewer, { [need.id]: need.cases - 1 });
      assert.deepEqual(evaluate(phase, fewer, { suite }).reasons, [`too_few_cases_${need.id}`]);
    }
  }
});

test("what was not measured is unknown, whatever the card says about it", () => {
  const phase = "security_intelligence";
  const none = card(phase, (d) => {
    d["metrics"] = metricsOf(d).slice(1);
    d["unmeasured"] = ["recall"];
  });
  assert.deepEqual(evaluate(phase, none), {
    ...{ phase, state: "unknown", reasons: ["unmeasured_recall"] },
  });
  const some = card(phase, (d) => Object.assign(metricsOf(d)[1]!, { numerator: 0, missing: 1 }));
  assert.deepEqual(evaluate(phase, some).reasons, ["incomplete_false_positives"]);
  // The missing case could still decide it.
  const close = card(phase, (d) => Object.assign(metricsOf(d)[0]!, { numerator: 94, missing: 1 }));
  assert.equal(evaluate(phase, close).state, "unknown");
  const claimed = card(phase, (d) =>
    Object.assign(metricsOf(d)[0]!, { numerator: 10, threshold: 0.1, met: true }),
  );
  assert.equal(evaluate(phase, claimed).state, "not_met");
});

test("another revision, class or suite closes the gate", () => {
  const phase = "read_only";
  for (const [key, value, reason] of [
    ["evidenceClass", "mock", "wrong_evidence_class"],
    ["evidenceClass", "dev_write", "wrong_evidence_class"],
    ["revision", "b".repeat(40), "changed_revision"],
    ["toolsDigest", sha256("x"), "changed_toolsDigest"],
    ["policyDigest", sha256("x"), "changed_policyDigest"],
    ["adapterDigest", sha256("x"), "changed_adapterDigest"],
    ["suite", { ref: "synthetic", digest: sha256("x"), cases: 100 }, "changed_suite"],
  ] as const) {
    const changed = card(phase, (d) => (d[key] = value));
    assert.deepEqual(evaluate(phase, changed), {
      ...{ phase, state: "not_met", reasons: [reason] },
    });
  }
});

test("only the host says who reviewed a card, and which one", () => {
  const phase = "read_only";
  const good = card(phase);
  const { review } = factsFor(phase, good);
  for (const [found, reason] of [
    [null, "not_reviewed"],
    [{ ...review, by: "" }, "not_reviewed"],
    [{ ...review, by: "Somebody nice" }, "not_reviewed"],
    [{ ...review, subject: sha256("another card") }, "not_reviewed"],
    [{ ...review, expiresAt: "2026-01-01T00:00:00.000Z" }, "not_reviewed"],
    [{ ...review, expiresAt: "never" }, "not_reviewed"],
    [{ ...review, by: "agent:builder" }, "self_review"],
  ] as const)
    assert.deepEqual(evaluate(phase, good, { review: found as never }), {
      ...{ phase, state: "not_met", reasons: [reason] },
    });
  // The name on the card is only a name.
  for (const reviewer of ["", "human:invented", "human:reviewer"]) {
    const claimed = card(phase, (d) => (d["reviewer"] = reviewer));
    assert.deepEqual(evaluate(phase, claimed, { review: null as never }).reasons, ["not_reviewed"]);
  }
});

test("cases that are left out of the count are noticed", () => {
  const phase = "read_only";
  const thousand = card(phase, (d) => {
    d["suite"] = { ref: "synthetic", digest: sha256("suite"), cases: 1000 };
  });
  const { suite } = factsFor(phase, thousand, { retrieval: 1000 });
  assert.deepEqual(evaluate(phase, thousand, { suite }), {
    ...{ phase, state: "not_met", reasons: ["other_cases_retrieval"] },
  });
  const { retrieval: _, ...others } = suite.cases as Record<string, number>;
  assert.deepEqual(evaluate(phase, thousand, { suite: { ...suite, cases: others } }).reasons, [
    "other_cases_retrieval",
  ]);
});

test("a good card alone waits for an independent owner", () => {
  const phase = "limited_autonomy";
  const good = card(phase);
  const { owner: right } = factsFor(phase, good);
  const other = card(phase, (d) => (d["unmeasured"] = ["something"]));
  for (const [owner, reason] of [
    [null, "no_owner_decision"],
    [{ ...right, by: "agent:builder" }, "owner_not_independent"],
    [{ ...right, by: "human:reviewer" }, "owner_not_independent"],
    [{ ...right, by: "" }, "owner_decision_not_valid"],
    [{ ...right, expiresAt: "2026-01-01T00:00:00.000Z" }, "owner_decision_not_valid"],
    [{ ...right, expiresAt: "never" }, "owner_decision_not_valid"],
    [{ ...right, subject: gateDigestOf("read_only", good) }, "owner_decision_not_valid"],
    [{ ...right, subject: gateDigestOf(phase, other) }, "owner_decision_not_valid"],
    [{ ...right, subject: good.digest }, "owner_decision_not_valid"],
  ] as const)
    assert.deepEqual(evaluate(phase, good, { owner: owner as never }), {
      ...{ phase, state: "awaiting_owner", reasons: [reason] },
    });
});

test("no phase brings another one with it", () => {
  for (const phase of PHASES)
    for (const other of PHASES)
      if (phase !== other) assert.notEqual(evaluate(other, card(phase)).state, "eligible");
});

test("a card that was edited, repeats itself or has more fields is refused", () => {
  const good = card("read_only");
  const refused = (input: unknown, reason: RegExp) =>
    assert.throws(
      () => evaluateGate("read_only", input, factsFor("read_only", good)),
      (error) =>
        error instanceof ConnectorError &&
        error.code === "invalid_request" &&
        reason.test(error.reason),
    );
  refused({ ...good, revision: "b".repeat(40) }, /digest/);
  refused({ ...good, unlocked: true }, /./);
  refused({ ...good, schemaVersion: 2 }, /./);
  refused(null, /./);
  refused(
    card("read_only", (d) => metricsOf(d).push(metricsOf(d)[0]!)),
    /twice/,
  );
  refused(
    card("read_only", (d) => (d["unmeasured"] = ["retrieval"])),
    /twice/,
  );
  refused(
    card("read_only", (d) => (metricsOf(d)[0]!["numerator"] = 101)),
    /more results/,
  );
});
