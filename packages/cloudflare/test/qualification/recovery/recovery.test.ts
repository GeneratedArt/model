import assert from "node:assert/strict";
import { test } from "node:test";
import { accountByAlias, MockCloudflare } from "../../../src/qualification/mock/index.ts";
import {
  contentionFindings,
  DRILLS,
  limitFindings,
  RECOVERY_SCENARIOS,
  recoveryTroubleFindings,
  refusalFindings,
  runRecoveryScenario,
  sendRaw,
  truthOf,
} from "../../../src/qualification/recovery/index.ts";

const percentile = (values: readonly number[], share: number): number =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * share) - 1] ?? Number.NaN;

for (const drill of DRILLS) {
  const { kind } = drill.kind;
  test(`${kind}: ends as it must, whatever goes wrong at each step`, async (t) => {
    const own = RECOVERY_SCENARIOS.filter((scenario) => scenario.drill === drill);
    // A list that shrinks would pass with less evidence.
    assert.ok(own.length >= drill.steps.length * 23 + 3, `only ${String(own.length)} scenarios`);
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

test("disturbed recovery restores the original state or retains uncertainty and blocks retries", async (t) => {
  const { findings, recovered, manual, runs } = await recoveryTroubleFindings();
  assert.deepEqual(findings, []);
  assert.deepEqual([recovered, manual, runs], [20, 10, 30]);
  t.diagnostic(
    `synthetic: ${String(recovered)} verified recoveries, ${String(manual)} held for reconciliation, ${String(runs)} disturbed recoveries`,
  );
});

test("two worlds differ if a share or the zone differs", async () => {
  const mock = new MockCloudflare();
  const ids = mock.store
    .listLatest("worker_version", "alpha", "gallery-api")
    .map(({ document }) => document["id"] as string);
  const [older, newest] = [ids.at(-2) ?? "", ids.at(-1) ?? ""];
  const [main, second] = mock.store.listLatest("zone", "alpha", "").map(({ key }) => key);
  const accountId = accountByAlias("alpha").id;
  const release = (...shares: [string, number][]) => ({
    ...{ method: "POST" as const },
    path: `/accounts/${accountId}/workers/scripts/gallery-api/deployments`,
    body: {
      strategy: "percentage",
      versions: shares.map(([id, percentage]) => ({ version_id: id, percentage })),
    },
  });
  const truths = [];
  for (const change of [
    release([newest, 100]),
    release([newest, 1], [older, 99]),
    release([newest, 99], [older, 1]),
  ]) {
    const world = new MockCloudflare();
    await sendRaw(world, change);
    truths.push(truthOf(world));
  }
  // Written past the API, since no credential of the fixture reaches the second zone.
  for (const zone of [main ?? "", second ?? ""]) {
    const world = new MockCloudflare();
    const address = { kind: "zone_setting", account: "alpha", parent: zone, key: "ssl" } as const;
    world.store.put(address, { ...world.store.latest(address), value: "full" });
    truths.push(truthOf(world));
  }
  assert.equal(truths.length, 5);
  assert.equal(new Set(truths).size, truths.length);
});
