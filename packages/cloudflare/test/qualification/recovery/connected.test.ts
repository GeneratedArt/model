import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityEvent } from "../../../src/core/contracts/index.ts";
import { type Drill, DRILLS, sendRaw, truthOf } from "../../../src/qualification/recovery/index.ts";
import { ConnectedBench } from "../identity.ts";

// The drills with the real grants, broker, policy and activity log. The release and queue drills
// are left out: an ID that exists only after the first step can be neither approved nor granted
// in advance. Both lanes document that.

const drill = (kind: string): Drill => {
  const found = DRILLS.find((one) => one.kind.kind === kind);
  assert.ok(found);
  return found;
};

for (const kind of ["drill.dns", "drill.setting", "drill.storage"]) {
  test(`${kind}: works with the real access parts`, async () => {
    const bench = await ConnectedBench.open(drill(kind));
    const receipt = await bench.run(await bench.plan(drill(kind)));
    assert.equal(receipt.status, "succeeded", receipt.reason ?? "");
  });

  test(`${kind}: each change is sent once, and the log stays sound`, async () => {
    const one = drill(kind);
    const bench = await ConnectedBench.open(one);
    const receipt = await bench.run(await bench.plan(one));
    assert.equal(receipt.status, "succeeded", receipt.reason ?? "");
    assert.equal(bench.sent.length, one.steps.length);
    const { log } = bench.world.identity;
    assert.deepEqual([log.open("atlas"), log.verify("atlas").problems], [[], []]);
    assert.equal(log.verify("atlas").byEvidence.observed, 0);
  });
}

test("a high-risk change can be undone, with an approval of its own", async () => {
  const one = drill("drill.setting");
  const bench = await ConnectedBench.open(one);
  const before = truthOf(bench.mock);
  const receipt = await bench.run(await bench.plan(one));
  assert.notEqual(truthOf(bench.mock), before);
  const recovery = await bench.recovery(receipt.planRef);
  const old = { planRef: recovery.ref, approvalRef: receipt.approvalRef ?? "" };
  await assert.rejects(bench.start().executor.execute(bench.context(), old), {
    code: "approval_invalid",
  });
  assert.equal(bench.sent.length, 1);
  assert.equal((await bench.run(recovery)).status, "succeeded");
  assert.equal(truthOf(bench.mock), before);
});

for (const who of ["agent:fixture", "agent:other"]) {
  const isSame = who === "agent:fixture";
  const what = isSame ? "the same person can go on" : "somebody else cannot";
  test(`after a crash before sending, ${what}`, async () => {
    const one = drill("drill.dns");
    const bench = await ConnectedBench.open(one);
    bench.world.grant({ principalId: "agent:other", resourceAliases: [one.target.alias] });
    const stored = await bench.plan(one);
    const approval = bench.approve(stored);
    const go = (principalId: string, crash?: Parameters<typeof bench.start>[0]) =>
      bench.start(crash).executor.execute(bench.context({ principalId }), approval);
    await assert.rejects(go("agent:fixture", { point: "before_intent", step: 0 }));
    await bench.mock.clock.sleep(100_000);
    if (!isSame) {
      const outcome = await go(who).catch((error: unknown) => error);
      assert.notEqual((outcome as { status?: string }).status, "succeeded");
      assert.equal(bench.sent.length, 0);
      return;
    }
    // Every context has a request ID of its own, as in another process.
    const receipt = await go(who);
    assert.equal(receipt.status, "succeeded", receipt.reason ?? "");
    assert.equal(bench.sent.length, 1);
    await go(who).catch(() => undefined);
    assert.equal(bench.sent.length, 1);
  });
}

for (const [point, status, count] of [
  ["after_intent", "unknown", 0],
  ["after_commit", "succeeded", 1],
] as const) {
  test(`crash ${point}: the truth is found and nothing is sent twice`, async () => {
    const one = drill("drill.dns");
    const bench = await ConnectedBench.open(one);
    const stored = await bench.plan(one);
    await assert.rejects(bench.run(stored, { point, step: 0 }));
    await bench.mock.clock.sleep(400_000);
    assert.equal((await bench.reconcile(stored.ref)).status, status);
    assert.equal(bench.sent.length, count);
    assert.equal(bench.world.identity.log.open("atlas").length, status === "unknown" ? 1 : 0);
  });
}

test("while a change is in doubt, nobody else can change the same thing", async () => {
  const one = drill("drill.dns");
  const bench = await ConnectedBench.open(one);
  const [step] = one.steps;
  assert.ok(step);
  const [first, second] = [await bench.plan(one), await bench.plan(one)];
  assert.notEqual(first.ref, second.ref);
  bench.mock.fault({ fault: { kind: "connection_reset" }, operation: step.operation });
  assert.equal((await bench.run(first)).status, "unknown");
  const sent = bench.sent.length;
  await assert.rejects(bench.run(second), { code: "conflict" });
  assert.equal(bench.sent.length, sent, "the second one sent nothing");

  await bench.mock.clock.sleep(400_000);
  assert.equal((await bench.reconcile(first.ref)).status, "unknown");
  await assert.rejects(bench.run(await bench.plan(one)), { code: "conflict" });
  assert.equal(bench.sent.length, sent);
});

// Nothing was ever signed, and the log can prove it. Meanwhile somebody else may have acted.
for (const what of ["nothing", "the same change", "another change"] as const)
  for (const isLate of [false, true]) {
    const where = isLate ? "before the log had its intent" : "before_sign";
    test(`crash ${where}, and somebody else made ${what}: it was never sent`, async () => {
      const one = drill("drill.setting");
      const bench = await ConnectedBench.open(one);
      const { log } = bench.world.identity;
      const append = log.append.bind(log);
      const held: ActivityEvent[] = [];
      if (isLate)
        log.append = (event) => {
          if (event.kind !== "intent" || held.length > 0) return append(event);
          held.push(event);
          return Promise.resolve({ eventId: "evt_lost", digest: event.argumentDigest });
        };
      const stored = await bench.plan(one);
      await assert.rejects(bench.run(stored, { point: "before_sign", step: 0 }));
      const [step] = one.steps;
      assert.ok(step);
      if (what === "the same change") await sendRaw(bench.mock, step.raw(bench.mock));
      if (what === "another change") await sendRaw(bench.mock, step.foreign(bench.mock));
      const before = truthOf(bench.mock);
      await bench.mock.clock.sleep(400_000);
      const receipt = await bench.reconcile(stored.ref);
      assert.equal(receipt.status, "failed", "whatever the target looks like now");
      assert.ok(receipt.steps.every(({ state }) => state !== "verified"));
      assert.deepEqual([bench.sent, truthOf(bench.mock)], [[], before]);

      // The intent was only slow. If the log took it now, a request could still be signed.
      const [late] = held;
      assert.equal(late !== undefined, isLate);
      if (late !== undefined) await assert.rejects(append(late));
      assert.deepEqual([log.open("atlas"), log.verify("atlas").problems], [[], []]);
      if (what === "the same change")
        // There is nothing left to change, so another change has to show that it is free.
        await sendRaw(bench.mock, step.foreign(bench.mock));
      assert.equal((await bench.run(await bench.plan(one))).status, "succeeded", "it is free");
    });
  }

for (const [name, interfere] of Object.entries({
  "the approval is revoked": (bench: ConnectedBench, approvalRef: string) => {
    bench.world.identity.approvals.revoke(approvalRef);
  },
  "the grant changes": (bench: ConnectedBench) => {
    bench.world.grant({ principalId: "agent:fixture", resourceAliases: ["drill-space"] });
  },
  "the credential is revoked": (bench: ConnectedBench) => {
    bench.world.identity.broker.revoke("alpha-dev");
  },
  "the provider ends the token": (bench: ConnectedBench) => {
    bench.mock.revoke("alpha-dev");
  },
})) {
  test(`between two steps, ${name}: the rest does not happen`, async () => {
    const one = drill("drill.storage");
    const bench = await ConnectedBench.open(one);
    const stored = await bench.plan(one);
    const { approvalRef } = bench.approve(stored);
    bench.onStep = (n) => {
      if (n === 1) interfere(bench, approvalRef);
    };
    const receipt = await bench.run(stored);
    assert.equal(receipt.status, "recovery_required", receipt.reason ?? "");
    assert.deepEqual(
      receipt.steps.map(({ state }) => state === "verified"),
      [true, false, false],
    );
    const stores = ["kv_namespace", "d1_database", "r2_bucket"] as const;
    const made = stores.filter((kind) =>
      bench.mock.store
        .listLatest(kind, "alpha", "")
        .some(({ document }) => JSON.stringify(document).includes('"drill-')),
    );
    assert.deepEqual(made, ["kv_namespace"]);
  });
}
