import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { ConnectorError } from "../../../src/core/contracts/index.ts";
import {
  evaluateGate,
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
const facts = {
  current: { ...REVISIONS, revision },
  preparedBy: "agent:builder",
  owner: { by: OWNER, expiresAt: "2026-02-01T00:00:00.000Z" },
  now: NOW,
};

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
    ...{ metrics, unmeasured: [] as string[], reviewer: "human:reviewer" },
  };
  change(draft);
  return { ...draft, digest: scorecardDigest(draft as unknown as Scorecard) };
}
const metricsOf = (draft: Record<string, unknown>) => draft["metrics"] as Record<string, unknown>[];

test("a gate is met at its exact numbers and not one below", () => {
  for (const phase of PHASES) {
    assert.deepEqual(evaluateGate(phase, card(phase), facts), {
      ...{ phase, state: "eligible", reasons: [] },
    });
    for (const [index, need] of GATES[phase].needs.entries()) {
      const worse = card(phase, (d) => {
        const metric = metricsOf(d)[index]!;
        metric["numerator"] = Number(metric["numerator"]) + (need.least === undefined ? 1 : -1);
      });
      const reason = `${need.least === undefined ? "above" : "below"}_${need.id}`;
      assert.deepEqual(evaluateGate(phase, worse, facts), {
        ...{ phase, state: "not_met", reasons: [reason] },
      });
      const fewer = card(phase, (d) => {
        Object.assign(metricsOf(d)[index]!, { numerator: 0, denominator: need.cases - 1 });
      });
      assert.deepEqual(evaluateGate(phase, fewer, facts).reasons, [`too_few_cases_${need.id}`]);
    }
  }
});

test("what was not measured is unknown, whatever the card says about it", () => {
  const phase = "security_intelligence";
  const none = card(phase, (d) => {
    d["metrics"] = metricsOf(d).slice(1);
    d["unmeasured"] = ["recall"];
  });
  assert.deepEqual(evaluateGate(phase, none, facts), {
    ...{ phase, state: "unknown", reasons: ["unmeasured_recall"] },
  });
  const some = card(phase, (d) => Object.assign(metricsOf(d)[1]!, { numerator: 0, missing: 1 }));
  assert.deepEqual(evaluateGate(phase, some, facts).reasons, ["incomplete_false_positives"]);
  // The missing case could still decide it.
  const close = card(phase, (d) => Object.assign(metricsOf(d)[0]!, { numerator: 94, missing: 1 }));
  assert.equal(evaluateGate(phase, close, facts).state, "unknown");
  const claimed = card(phase, (d) =>
    Object.assign(metricsOf(d)[0]!, { numerator: 10, threshold: 0.1, met: true }),
  );
  assert.equal(evaluateGate(phase, claimed, facts).state, "not_met");
});

test("another revision, class or reviewer closes the gate", () => {
  const phase = "read_only";
  for (const [key, value, reason] of [
    ["evidenceClass", "mock", "wrong_evidence_class"],
    ["evidenceClass", "dev_write", "wrong_evidence_class"],
    ["revision", "b".repeat(40), "changed_revision"],
    ["toolsDigest", sha256("x"), "changed_toolsDigest"],
    ["policyDigest", sha256("x"), "changed_policyDigest"],
    ["adapterDigest", sha256("x"), "changed_adapterDigest"],
    ["reviewer", null, "not_reviewed"],
    ["reviewer", "agent:builder", "self_review"],
  ] as const) {
    const changed = card(phase, (d) => (d[key] = value));
    assert.deepEqual(evaluateGate(phase, changed, facts), {
      ...{ phase, state: "not_met", reasons: [reason] },
    });
  }
});

test("a good card alone waits for an independent owner", () => {
  const phase = "limited_autonomy";
  for (const [owner, reason] of [
    [null, "no_owner_decision"],
    [{ ...facts.owner, by: "agent:builder" }, "owner_not_independent"],
    [{ ...facts.owner, by: "human:reviewer" }, "owner_not_independent"],
    [{ ...facts.owner, expiresAt: "2026-01-01T00:00:00.000Z" }, "owner_decision_expired"],
    [{ ...facts.owner, expiresAt: "never" }, "owner_decision_expired"],
  ] as const)
    assert.deepEqual(evaluateGate(phase, card(phase), { ...facts, owner }), {
      ...{ phase, state: "awaiting_owner", reasons: [reason] },
    });
});

test("no phase brings another one with it", () => {
  for (const phase of PHASES)
    for (const other of PHASES)
      if (phase !== other)
        assert.notEqual(evaluateGate(other, card(phase), facts).state, "eligible");
});

test("a card that was edited, repeats itself or has more fields is refused", () => {
  const good = card("read_only");
  const refused = (input: unknown, reason: RegExp) =>
    assert.throws(
      () => evaluateGate("read_only", input, facts),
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
