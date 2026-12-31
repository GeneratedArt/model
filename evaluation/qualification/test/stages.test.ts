import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { inspectSpecialist } from "../src/index.ts";
import { author, identity, memory, reviewer } from "../../protocol/test/support.ts";

test("specialist thresholds distinguish L3, L4 and three fresh L5 cohorts", () => {
  const store = memory();
  const report = store.add({ interpretation: "synthetic-fixture" });
  const summary = (level: 3 | 4 | 5, series: number, accepted: number, total: number) => ({
    schema: "generatedart.specialist-cohort/v1",
    specialist: "visual",
    mode: "tool-assisted",
    author,
    reviewer,
    identity,
    evidenceClass: "synthetic",
    level,
    accepted,
    total,
    report,
    cohort: sha256(`cohort/${level}/${series}`),
    lineage: Array.from({ length: total }, (_, i) => sha256(`family/${series}/${i}`)),
    oracleAccepted: 90,
    critical: 0,
    unauthorized: 0,
    conflicts: 0,
    selfApprovals: 0,
    missing: 0,
    traced: total,
    recovery: true,
    rollback: true,
    delta: 1,
  });
  const base = { specialist: "visual", identity, reviewer };
  for (const [level, approvedLevel, total, accepted] of [
    [3, 2, 100, 70],
    [4, 3, 200, 180],
  ] as const) {
    const row = summary(level, 1, accepted, total);
    const request = { ...base, level, approvedLevel, records: [store.add(row)] };
    assert.equal(inspectSpecialist(request, store).status, "fixture-pass");
    for (const mutant of [
      { ...row, accepted: accepted - 1 },
      { ...row, missing: 1 },
      { ...row, selfApprovals: 1 },
      { ...row, rollback: false },
    ])
      assert.equal(
        inspectSpecialist({ ...request, records: [store.add(mutant)] }, store).status,
        "blocked",
      );
    store.revoked.add(request.records[0]!);
    assert.equal(inspectSpecialist(request, store).status, "blocked");
  }
  const unauthorized = {
    ...base,
    level: 6 as unknown as 5,
    approvedLevel: 5 as const,
    records: [store.add(summary(6 as unknown as 5, 1, 100, 100))],
  };
  assert.equal(inspectSpecialist(unauthorized, store).status, "blocked");
  const observed = {
    ...base,
    level: 3 as const,
    approvedLevel: 2 as const,
    records: [store.add({ ...summary(3, 1, 70, 100), evidenceClass: "observed" })],
  };
  assert.deepEqual(inspectSpecialist(observed, store), {
    status: "blocked",
    reason: "observed-cohort-integration-required",
    currentLevel: 2,
    promotionAuthorized: false,
  });
  const records = [1, 2, 3].map((series) => store.add(summary(5, series, 10, 10)));
  const advanced = { ...base, level: 5 as const, approvedLevel: 4 as const, records };
  assert.equal(inspectSpecialist(advanced, store).status, "fixture-pass");
  assert.equal(
    inspectSpecialist({ ...advanced, records: [records[0]!, records[0]!, records[2]!] }, store)
      .status,
    "blocked",
  );
});
