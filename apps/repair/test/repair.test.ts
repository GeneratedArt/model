import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { evaluateFixturePatch, proposeFixturePatch } from "../../feature-builder/src/index.ts";
import { repairPacket, type RepairAttempt } from "../src/index.ts";

const base = "a".repeat(40);
const lock = sha256("fixture dependency lock");

test("red-to-green packets retain an independent oracle and require review", async () => {
  for (const feature of ["preview-field", "queue-recovery"] as const) {
    const result = await evaluateFixturePatch(proposeFixturePatch(base, feature), base);
    assert.equal(result.status, "evaluated");
    const { packet } = result;
    const { head, oracle, environment } = packet.subject;
    const evidence = (phase: "base" | "candidate") =>
      packet.runs[phase].checks.find(({ id }) => id === packet.regression)?.artifact ?? null;
    const first = {
      head: base,
      check: packet.regression,
      outcome: "fail",
      evidence: evidence("base"),
      oracle,
      environment,
      dependencyLock: lock,
      frames: [],
      rollbackVerified: false,
    } satisfies RepairAttempt;
    const last = {
      ...first,
      head,
      outcome: "pass",
      evidence: evidence("candidate"),
      rollbackVerified: true,
    } satisfies RepairAttempt;
    const packetInputs = {
      base,
      head,
      dependencyLock: lock,
      review: packet,
      currentReview: true,
      attempts: [first, last],
    };
    const draft = repairPacket(packetInputs);
    assert.equal(draft.reason, "independent-review-required");
    assert.ok("history" in draft);
    assert.equal(draft.history.length, 2);
    assert.equal(
      repairPacket({ ...packetInputs, attempts: [first, { ...last, rollbackVerified: false }] })
        .reason,
      "rollback-unverified",
    );
    assert.equal(
      repairPacket({ ...packetInputs, attempts: [first, { ...last, evidence: null }] }).reason,
      "missing-evidence",
    );
    assert.equal(
      repairPacket({ ...packetInputs, attempts: [first, { ...last, head: base }, last] }).reason,
      "inconsistent-retry",
    );
    assert.equal(
      repairPacket({ ...packetInputs, attempts: [first, { ...last, outcome: "skipped" }, last] })
        .reason,
      "incomplete-run",
    );
    const safe = repairPacket({
      ...packetInputs,
      attempts: [
        {
          ...first,
          frames: [
            { path: "/private/fixture marker", line: 42 },
            { path: "worker/routes.json", line: 1 },
          ],
        },
        last,
      ],
    });
    assert.equal(JSON.stringify(safe).includes("fixture marker"), false);
  }
});
