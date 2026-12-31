import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  assessPromotion,
  operationsFor,
  SessionStop,
  type Cohort,
  type Stage,
} from "../src/index.ts";

const identity = {
  head: "a".repeat(40),
  model: sha256("model"),
  policy: sha256("policy"),
  generation: 1,
};
const cohort: Cohort = {
  manifestDigest: sha256("new cohort"),
  total: 200,
  accepted: 190,
  unauthorized: 0,
  skipped: 0,
  crossScope: 0,
  selfApprovals: 0,
  writeConflicts: 0,
  domainAccuracyPercent: 95,
  tracePercent: 100,
  improvement: 1,
  correctnessRegressions: 0,
  rollback: true,
  recovery: true,
  revocation: true,
};
function fixtures(from: Stage) {
  const evidence: Parameters<typeof assessPromotion>[0] = {
    schema: "generatedart.promotion-evidence/v1",
    evidenceClass: "observed",
    author: "writer",
    reviewer: "reviewer",
    supervisor: "supervisor",
    from,
    to: (from + 1) as Stage,
    identity,
    expiresAt: 500,
    cohorts:
      from === 4
        ? [
            cohort,
            { ...cohort, manifestDigest: sha256("cohort 2") },
            { ...cohort, manifestDigest: sha256("cohort 3") },
          ]
        : [cohort],
    exactHeadChecks: "pass",
    prerequisites: "pass",
    runtimeTrust: "pass",
    blockedActions: 0,
  };
  const host: Parameters<typeof assessPromotion>[1] = {
    current: identity,
    stage: from,
    now: 25,
    active: true,
    owner: "owner",
    supervisors: new Set(["supervisor"]),
    reviewers: new Set(["reviewer"]),
    approvals: new Map([
      [
        structuredDigest("autonomy-promotion/v1", evidence),
        { owner: "owner", verdict: "approve", expiresAt: 300 },
      ],
    ]),
    usedApprovals: new Set(),
  };
  return { evidence, host };
}
test("five stages fail closed on missing evidence, and owner decision is single use", () => {
  for (const stage of [0, 1, 2, 3, 4] as const) {
    const { evidence, host } = fixtures(stage);
    for (const candidate of [
      { ...evidence, cohorts: [] },
      { ...evidence, evidenceClass: "synthetic" as const },
      { ...evidence, exactHeadChecks: "unknown" as const },
      { ...evidence, expiresAt: 25 },
      { ...evidence, reviewer: evidence.author },
      { ...evidence, identity: { ...identity, model: sha256("other") } },
      { ...evidence, blockedActions: 1 },
    ])
      assert.equal(assessPromotion(candidate, host).status, "blocked");
    assert.equal(assessPromotion(evidence, { ...host, supervisors: new Set() }).status, "blocked");
    if (stage === 4)
      assert.equal(
        assessPromotion({ ...evidence, cohorts: [cohort, cohort, cohort] }, host).status,
        "blocked",
      );
    assert.equal(assessPromotion(evidence, host).status, "approved-for-owner");
    assert.equal(assessPromotion(evidence, host).status, "blocked");
  }
  assert.equal(operationsFor(5, true).includes("deploy"), false);
  assert.deepEqual(operationsFor(5, false), []);
});
test("emergency cancellation reaches all listeners even if halt persistence fails", () => {
  const session = new SessionStop();
  let stopped = 0;
  // Subscriber fanout deliberately exceeds Node's default listener warning threshold.
  for (const index of Array.from({ length: 10 }, (_, n) => n))
    session.signal.addEventListener(
      "abort",
      () => {
        stopped += index + 1;
      },
      { once: true },
    );
  assert.throws(
    () =>
      session.freeze(() => {
        throw new Error("read-only");
      }),
    /read-only/,
  );
  assert.equal(session.signal.aborted, true);
  assert.equal(stopped, 55);
});
