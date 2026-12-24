import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contentionFindings,
  DRILLS,
  limitFindings,
  RECOVERY_SCENARIOS,
  recoveryTroubleFindings,
  refusalFindings,
  runRecoveryScenario,
} from "../../../src/qualification/recovery/index.ts";

const percentile = (values: readonly number[], share: number): number =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * share) - 1] ?? Number.NaN;

for (const drill of DRILLS) {
  const { kind } = drill.kind;
  test(`${kind}: ends as it must, whatever goes wrong at each step`, async (t) => {
    const own = RECOVERY_SCENARIOS.filter((scenario) => scenario.drill === drill);
    // A list that shrinks would pass with less evidence.
    assert.ok(own.length >= drill.steps.length * 22 + 3, `only ${String(own.length)} scenarios`);
    const elapsed: number[] = [];
    let requests = 0;
    for (const scenario of own) {
      const result = await runRecoveryScenario(scenario);
      assert.deepEqual(result.findings, [], scenario.id);
      elapsed.push(result.elapsedMs);
      requests += result.requests;
    }
    const p95 = String(percentile(elapsed, 0.95));
    t.diagnostic(
      `synthetic: ${String(own.length)} scenarios, ${String(requests)} changes sent, ` +
        `p95 ${p95} ms of virtual time`,
    );
  });
}

test("what is forbidden changes nothing", async (t) => {
  const { findings, attempts, changes } = await refusalFindings();
  assert.deepEqual(findings, []);
  assert.equal(changes, 0);
  assert.equal(attempts, 78);
  t.diagnostic(`synthetic: ${String(attempts)} forbidden attempts, 0 changes`);
});

test("approvals are used once, and a rollback does not promise more than it does", async () => {
  assert.deepEqual(await limitFindings(), []);
});

test("executors and plans do not get in each other's way", async () => {
  assert.deepEqual(await contentionFindings(), []);
});

test("a recovery that is disturbed itself still gets back to the start", async (t) => {
  const { findings, recovered, runs } = await recoveryTroubleFindings();
  assert.deepEqual(findings, []);
  assert.deepEqual([recovered, runs], [30, 30]);
  t.diagnostic(`synthetic: ${String(recovered)} of ${String(runs)} disturbed recoveries succeeded`);
});
