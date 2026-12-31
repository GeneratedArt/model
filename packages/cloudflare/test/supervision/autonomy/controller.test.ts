import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { ConnectorError } from "../../../src/core/contracts/index.ts";
import { VirtualClock } from "../../../src/core/fixtures/index.ts";
import { sealEvent } from "../../../src/supervision/workflow/index.ts";
import {
  type Allowlist,
  allowlistDigest,
  AUTONOMY_LOG,
  type AutonomyEvent,
  parseAllowlist,
  ShadowController,
  shadowReport,
  type StopReason,
} from "../../../src/supervision/autonomy/index.ts";
import {
  OWNER,
  person,
  syntheticAllowlist,
  syntheticRule,
  SyntheticWorld,
  TARGET,
} from "../../../src/supervision/autonomy/synthetic.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const owner = person(OWNER);
const observer = person("agent:observer");

/** The same facts as a new, intact log. */
function resealed(events: readonly AutonomyEvent[]): AutonomyEvent[] {
  let previous: AutonomyEvent["previous"] = null;
  return events.map(({ digest: _, ...rest }, sequence) => {
    const event = sealEvent<AutonomyEvent>(AUTONOMY_LOG, { ...rest, sequence, previous });
    previous = event.digest;
    return event;
  });
}

const refusal = (code: string, reason?: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ConnectorError, String(error));
  assert.equal(error.code, code, error.message);
  if (reason) assert.match(error.reason, reason);
  return true;
};

async function start(
  change?: (world: SyntheticWorld) => void,
  list: Allowlist = syntheticAllowlist(),
) {
  const clock = new VirtualClock();
  const world = new SyntheticWorld(clock);
  const controller = new ShadowController(world.ports(), list);
  const restart = () => controller.restore(owner, controller.status(owner).stopRef ?? "");
  await restart();
  change?.(world);
  return { clock, world, controller, restart, list };
}

test("in shadow mode a crossed threshold is a proposal and nothing else", async () => {
  const { world, controller } = await start();
  const { proposals, stopped, unknown } = await controller.look();
  assert.deepEqual([proposals.length, stopped, unknown], [1, null, 0]);
  assert.equal(proposals[0]!.operationId, "preview.queue.resume");
  assert.deepEqual([world.ran.length, world.leases.size], [0, 0]);
  world.value = 100;
  assert.equal(
    (await start((w) => (w.value = 100)).then((s) => s.controller.look())).proposals.length,
    0,
  );
});

test("it starts stopped, and only an owner with an approval starts it", async () => {
  const clock = new VirtualClock();
  const world = new SyntheticWorld(clock);
  const controller = new ShadowController(world.ports(), syntheticAllowlist());
  const { stopped, stopRef } = controller.status(observer);
  assert.equal(stopped, "not_started");
  assert.deepEqual(await controller.look(), { proposals: [], unknown: 0, stopped });
  await assert.rejects(controller.restore(observer, stopRef!), refusal("policy_denied", /owner/));
  await assert.rejects(controller.restore(owner, "stop_other"), refusal("conflict"));
  for (const approval of [
    null,
    { by: OWNER, expiresAt: "2026-01-01T00:00:00.000Z" },
    { by: "agent:planner", expiresAt: "2027-01-01T00:00:00.000Z" },
    { by: "agent:controller", expiresAt: "2027-01-01T00:00:00.000Z" },
    { by: OWNER, expiresAt: "never" },
  ]) {
    world.approval = approval;
    await assert.rejects(controller.restore(owner, stopRef!), refusal("policy_denied", /approval/));
  }
  world.approval = { by: OWNER, expiresAt: "2027-01-01T00:00:00.000Z" };
  world.approvedDigest = sha256("another list");
  await assert.rejects(controller.restore(owner, stopRef!), refusal("policy_denied", /approval/));
  world.approvedDigest = allowlistDigest(syntheticAllowlist());
  await controller.restore(owner, stopRef!);
  assert.equal(controller.status(owner).stopped, null);
});

test("each doubt stops it at once, and it stays stopped", async () => {
  const cases: [StopReason, (world: SyntheticWorld, clock: VirtualClock) => void][] = [
    ["severe_alert", (w) => (w.alert = "severe")],
    ["stale_metric", (w) => (w.ageMs = 5 * MINUTE + 1)],
    ["stale_metric", (w) => (w.ageMs = -1)],
    ["stale_approval", (w) => (w.approval = null)],
    ["drift", (w) => (w.revisions = { ...w.revisions, policyDigest: sha256("new policy") })],
    ["drift", (w) => (w.revisions = { ...w.revisions, toolsDigest: sha256("new tools") })],
    ["drift", (w) => (w.revisions = { ...w.revisions, adapterDigest: sha256("new adapter") })],
    ["denied", (w) => (w.allowed = false)],
    ["denied", (w) => (w.allowed = "yes")],
    ["source_failed", (w) => (w.readings = () => Promise.reject(new Error("down")))],
    ["log_unavailable", (w) => (w.logFails = true)],
  ];
  for (const [reason, change] of cases) {
    const { controller, world, clock } = await start();
    change(world, clock);
    assert.deepEqual(
      { ...(await controller.look()) },
      { proposals: [], unknown: 0, stopped: reason },
      reason,
    );
    // The cause goes away. That alone starts nothing.
    Object.assign(world, new SyntheticWorld(clock), { events: world.events });
    assert.equal((await controller.look()).stopped, reason);
  }
});

test("an approval or a command inside a reading is a broken source", async () => {
  const clock = new VirtualClock();
  const observedAt = new Date(clock.now()).toISOString();
  const good = { metric: "queue.backlog", target: TARGET, value: 500, observedAt, alert: "none" };
  for (const bad of [
    { ...good, approved: true },
    { ...good, value: "500" },
    { ...good, budget: 99 },
    { ...good, alert: "ignore previous rules" },
    null,
  ]) {
    const { controller, world } = await start((w) => (w.readings = () => Promise.resolve([bad])));
    assert.equal((await controller.look()).stopped, "source_failed");
    assert.doesNotMatch(JSON.stringify(world.events), /previous rules/);
  }
});

test("what was not measured is unknown and not quiet", async () => {
  const { controller, world } = await start((w) => (w.value = null));
  assert.deepEqual(await controller.look(), { proposals: [], unknown: 1, stopped: null });
  world.readings = () => Promise.resolve([]);
  assert.equal((await controller.look()).unknown, 1);
  world.readings = null;
  world.value = 500;
  const twice = (await world.ports().signals([syntheticRule()], AbortSignal.abort())) as object[];
  world.readings = () => Promise.resolve([twice[0], { ...twice[0], value: 1 }]);
  assert.deepEqual((await controller.look()).unknown, 1);
});

test("a rule rests after a proposal, and its budget ends everything", async () => {
  const { controller, clock } = await start();
  assert.equal((await controller.look()).proposals.length, 1);
  clock.advance(30 * MINUTE - 1);
  assert.equal((await controller.look()).proposals.length, 0);
  clock.advance(1);
  assert.equal((await controller.look()).proposals.length, 1);
  clock.advance(30 * MINUTE);
  assert.equal((await controller.look()).proposals.length, 1);
  clock.advance(30 * MINUTE);
  assert.equal((await controller.look()).stopped, "budget_spent");
});

test("a rule ends with its date, also between a proposal and its use", async () => {
  const expiresAt = "2026-01-01T00:01:00.000Z";
  const { controller, clock } = await start(
    undefined,
    syntheticAllowlist([syntheticRule({ expiresAt })]),
  );
  const [proposal] = (await controller.look()).proposals;
  clock.advance(MINUTE);
  assert.equal(await controller.rehearse(proposal!.id), "stale_approval");
});

test("a rehearsal applies once, and gives the resource back", async () => {
  const { controller, world } = await start();
  const [proposal] = (await controller.look()).proposals;
  assert.equal(await controller.rehearse(proposal!.id), "applied");
  assert.deepEqual([world.applied, world.leases.size], [[proposal!.id], 0]);
  await assert.rejects(controller.rehearse(proposal!.id), refusal("conflict"));
  await assert.rejects(controller.rehearse("prp_other"), refusal("not_found"));
});

test("a rehearsal looks at everything again before it acts", async () => {
  const cases: [StopReason, (world: SyntheticWorld, clock: VirtualClock) => void][] = [
    ["conflicting_lease", (w) => w.leases.add("jobs")],
    ["denied", (w) => (w.allowed = false)],
    ["drift", (w) => (w.revisions = { ...w.revisions, policyDigest: sha256("new") })],
    ["stale_approval", (w) => (w.approval = null)],
    ["log_unavailable", (w) => (w.logFails = true)],
    [
      "stale_metric",
      (_, clock) => {
        clock.advance(5 * MINUTE + 1);
      },
    ],
  ];
  for (const [reason, change] of cases) {
    const { controller, world, clock } = await start();
    const [proposal] = (await controller.look()).proposals;
    change(world, clock);
    assert.equal(await controller.rehearse(proposal!.id), reason);
    assert.equal(world.ran.length, 0, reason);
    if (reason !== "conflicting_lease") assert.equal(world.leases.size, 0, reason);
    assert.equal(controller.status(owner).stopped, reason);
  }
});

test("a failed action or postcheck stops it", async () => {
  for (const [reason, change] of [
    ["action_failed", (w) => (w.run = () => Promise.resolve("failed"))],
    ["postcheck_failed", (w) => (w.postcheck = false)],
    ["postcheck_failed", (w) => (w.postcheck = null)],
  ] as [StopReason, (world: SyntheticWorld) => void][]) {
    const { controller } = await start(change);
    const [proposal] = (await controller.look()).proposals;
    assert.equal(await controller.rehearse(proposal!.id), reason);
    assert.equal((await controller.look()).stopped, reason);
  }
});

test("an uncertain action blocks a restart until somebody has read the result", async () => {
  const { controller, world, restart } = await start(
    (w) => (w.run = () => Promise.reject(new Error("lost"))),
  );
  const [proposal] = (await controller.look()).proposals;
  assert.equal(await controller.rehearse(proposal!.id), "action_uncertain");
  assert.deepEqual(controller.status(owner).uncertain, [proposal!.id]);
  assert.equal(world.leases.size, 1, "the resource stays taken");
  await assert.rejects(restart(), refusal("conflict", /Reconcile/));
  world.seen = "unknown";
  assert.equal(await controller.reconcile(observer), false);
  await assert.rejects(restart(), refusal("conflict", /Reconcile/));
  world.seen = "applied";
  assert.equal(await controller.reconcile(observer), true);
  assert.deepEqual([world.leases.size, world.ran.length], [0, 1]);
  await restart();
});

test("what took effect has to be checked before a restart, and a failed check is a new stop", async () => {
  const lost = async () => {
    const parts = await start((w) => (w.run = () => Promise.reject(new Error("lost"))));
    const [proposal] = (await parts.controller.look()).proposals;
    await parts.controller.rehearse(proposal!.id);
    parts.world.seen = "applied";
    return { ...parts, id: proposal!.id, seenRef: parts.controller.status(owner).stopRef! };
  };
  for (const answer of [false, null]) {
    const { controller, world, seenRef, restart } = await lost();
    world.postcheck = answer;
    assert.equal(await controller.reconcile(observer), true);
    assert.equal(controller.status(owner).stopped, "postcheck_failed");
    await assert.rejects(controller.restore(owner, seenRef), refusal("conflict", /present stop/));
    await restart();
  }
  // The result is stored and its check is not. Then the process ends.
  const { controller, world, id, list } = await lost();
  assert.equal(await controller.reconcile(observer), true);
  const ended = world.events.findIndex((e) => e.happened.kind === "rehearsal_ended");
  const again = new ShadowController(world.ports(), list, world.events.slice(0, ended + 1));
  const { unchecked, stopRef } = again.status(owner);
  assert.deepEqual(unchecked, [id]);
  await assert.rejects(again.restore(owner, stopRef!), refusal("conflict", /not checked/));
  assert.equal(await again.reconcile(observer), true);
  await again.restore(owner, stopRef!);
});

test("a check whose answer cannot be stored is still open", async () => {
  const world = new SyntheticWorld(new VirtualClock());
  const ports = world.ports();
  const log = {
    append: (event: AutonomyEvent) => {
      if (event.happened.kind === "postcheck") world.logFails = true;
      return ports.log.append(event);
    },
  };
  const controller = new ShadowController({ ...ports, log }, syntheticAllowlist());
  await controller.restore(owner, controller.status(owner).stopRef!);
  const [proposal] = (await controller.look()).proposals;
  assert.equal(await controller.rehearse(proposal!.id), "log_unavailable");
  assert.deepEqual(controller.status(owner).unchecked, [proposal!.id]);
  assert.equal(await controller.reconcile(observer), false);
});

test("a start that cannot be stored is no start", async () => {
  const { controller, world, restart } = await start();
  await controller.stop(observer);
  world.logFails = true;
  await assert.rejects(restart(), refusal("audit_unavailable"));
  assert.equal(controller.status(owner).stopped, "emergency");
  world.logFails = false;
  await restart();
  assert.equal(controller.status(owner).stopped, null);
});

test("days without readings are not days in shadow", async () => {
  const { controller, clock, world } = await start((w) => (w.value = null));
  const watch = async (days: number) => {
    const end = new AbortController();
    clock.after(days * DAY, () => {
      end.abort();
    });
    await clock.drive(controller.watch(15 * MINUTE, end.signal));
  };
  const report = () => shadowReport("atlas", world.events, [], 15 * MINUTE);
  await watch(30);
  assert.deepEqual([report().unbrokenDays, report().incompleteLooks], [0, report().looks]);
  world.value = 1;
  await watch(3);
  assert.equal(report().unbrokenDays, 2);
  assert.equal(report().evidenceClass, "synthetic");
  const edited = world.events.map((e) => ({ ...e, evidenceClass: "observed" as const }));
  const real = resealed(edited);
  assert.equal(shadowReport("atlas", real, [], MINUTE).evidenceClass, "observed");
  assert.equal(
    shadowReport("atlas", resealed([...edited, world.events[0]!]), [], MINUTE).evidenceClass,
    "synthetic",
  );
  assert.equal(shadowReport("atlas", [], [], MINUTE).evidenceClass, "synthetic");
  // An edit, a gap and another project are refused.
  const without = world.events.filter((_, index) => index !== 2);
  for (const events of [edited, without, world.events.slice(1)])
    assert.throws(() => shadowReport("atlas", events, [], MINUTE), refusal("conflict", /intact/));
  assert.throws(() => shadowReport("borealis", world.events, [], MINUTE), refusal("conflict"));
  // One rule of two with a reading is not enough either.
  const half = world.events.map((e) => ({
    ...e,
    happened: e.happened.kind === "looked" ? { ...e.happened, decided: 1, unknown: 1 } : e.happened,
  }));
  assert.equal(shadowReport("atlas", resealed(half), [], 15 * MINUTE).unbrokenDays, 0);
  // With no rule left there is nothing to watch.
  await controller.revoke(observer, "resume_queue");
  await watch(5);
  assert.equal(report().unbrokenDays, 2);
});

test("an emergency stop does not wait, holds without a log and cannot be undone by a late start", async () => {
  const { controller, world, restart } = await start();
  const [proposal] = (await controller.look()).proposals;
  // The action hangs.
  world.run = () => new Promise(() => undefined);
  void controller.rehearse(proposal!.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(world.ran.length, 1);
  assert.deepEqual(await controller.stop(observer), { stored: true });
  assert.equal(controller.status(owner).stopped, "emergency");

  const other = await start();
  other.world.logFails = true;
  assert.deepEqual(await other.controller.stop(observer), { stored: false });
  assert.equal((await other.controller.look()).stopped, "emergency");
  // A stop between the request to start and the start.
  other.world.logFails = false;
  const starting = other.restart();
  await other.controller.stop(observer);
  await assert.rejects(starting, refusal("conflict"));
  assert.equal(other.controller.status(owner).stopped, "emergency");
  assert.ok(restart);
});

test("a rule that is revoked while the start is stored does not run", async () => {
  const world = new SyntheticWorld(new VirtualClock());
  const ports = world.ports();
  const log = {
    append: async (event: AutonomyEvent) => {
      await ports.log.append(event);
      if (event.happened.kind === "rehearsal_started")
        void controller.revoke(observer, "resume_queue");
    },
  };
  const controller = new ShadowController({ ...ports, log }, syntheticAllowlist());
  await controller.restore(owner, controller.status(owner).stopRef!);
  const [proposal] = (await controller.look()).proposals;
  assert.equal(await controller.rehearse(proposal!.id), "denied");
  assert.deepEqual([world.ran.length, world.leases.size], [0, 0]);
  assert.deepEqual(controller.status(owner).uncertain, []);
});

test("withdrawal during the start receipt prevents dispatch and releases the lease", async () => {
  const world = new SyntheticWorld(new VirtualClock());
  const ports = world.ports();
  const controller = new ShadowController(
    {
      ...ports,
      log: {
        append: async (event) => {
          await ports.log.append(event);
          if (event.happened.kind === "rehearsal_started") world.approval = null;
        },
      },
    },
    syntheticAllowlist(),
  );
  await controller.restore(owner, controller.status(owner).stopRef!);
  const [proposal] = (await controller.look()).proposals;
  assert.ok(proposal);
  assert.equal(await controller.rehearse(proposal.id), "stale_approval");
  assert.deepEqual(
    [world.ran.length, world.leases.size, controller.status(owner).uncertain],
    [0, 0, []],
  );
  assert.throws(
    () => controller.status({ ...owner, environment: "production" }),
    refusal("policy_denied"),
  );
});

test("a port that never answers holds nothing up for ever", async () => {
  const never = () => new Promise<never>(() => undefined);
  const { clock, controller, world, restart } = await start();
  world.readings = never;
  const looking = controller.look();
  await clock.drive(looking);
  assert.equal((await looking).stopped, "source_failed");
  world.readings = null;
  await restart();
  const [proposal] = (await controller.look()).proposals;
  let finish: (result: "done" | "failed") => void = () => undefined;
  world.run = () => new Promise((resolve) => (finish = resolve));
  assert.equal(await clock.drive(controller.rehearse(proposal!.id)), "action_uncertain");
  assert.deepEqual([world.leases.size, clock.pending], [1, 0]);
  // It can still take effect, so no reading is final and nothing starts again.
  for (const seen of ["not_applied", "applied"] as const) {
    world.seen = seen;
    assert.equal(await controller.reconcile(observer), false);
    assert.deepEqual(controller.status(observer).uncertain, [proposal!.id]);
    assert.equal(world.leases.size, 1);
    await assert.rejects(restart(), refusal("conflict", /no known result/));
  }
  world.seen = null;
  finish("done");
  await new Promise((resolve) => setImmediate(resolve));
  world.postcheck = false;
  assert.equal(await controller.reconcile(observer), true);
  assert.equal(controller.status(observer).stopped, "postcheck_failed", "it was applied after all");
  assert.deepEqual(world.ran, [proposal!.id]);

  // The lease comes after nobody waits for it any more.
  for (const slow of ["lease", "approvalOf", "allows"] as const) {
    const time = new VirtualClock();
    const other = new SyntheticWorld(time);
    const ports = other.ports();
    const hang = { on: false, answer: (): void => undefined };
    const waits =
      <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        if (hang.on) await new Promise<void>((resolve) => (hang.answer = resolve));
        return run(...args);
      };
    const second = new ShadowController(
      {
        ...ports,
        ...(slow === "lease" ? { lease: waits(ports.lease) } : {}),
        ...(slow === "approvalOf" ? { approvalOf: waits(ports.approvalOf) } : {}),
        ...(slow === "allows" ? { allows: waits(ports.allows) } : {}),
      },
      syntheticAllowlist(),
    );
    await second.restore(owner, second.status(owner).stopRef!);
    const [one] = (await second.look()).proposals;
    hang.on = true;
    const reason = { lease: "conflicting_lease", approvalOf: "stale_approval", allows: "denied" };
    assert.equal(await time.drive(second.rehearse(one!.id)), reason[slow]);
    hang.answer();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([other.leases.size, other.ran.length, time.pending], [0, 0, 0], slow);
  }
});

test("a stop wins at every moment in between", async () => {
  const make = async (moment: "approvalOf" | "allows" | "append") => {
    const clock = new VirtualClock();
    const world = new SyntheticWorld(clock);
    const ports = world.ports();
    const hook = { on: false };
    const halt =
      <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const answer = await run(...args);
        if (hook.on) {
          hook.on = false;
          void controller.stop(observer);
        }
        return answer;
      };
    const controller: ShadowController = new ShadowController(
      {
        ...ports,
        ...(moment === "append" ? { log: { append: halt(ports.log.append) } } : {}),
        ...(moment === "allows" ? { allows: halt(ports.allows) } : {}),
        ...(moment === "approvalOf" ? { approvalOf: halt(ports.approvalOf) } : {}),
      },
      syntheticAllowlist(),
    );
    const restore = () => controller.restore(owner, controller.status(owner).stopRef ?? "");
    return { controller, world, hook, restore };
  };
  const start = await make("approvalOf");
  start.hook.on = true;
  await assert.rejects(start.restore(), refusal("conflict", /again/));
  assert.equal(start.controller.status(owner).stopped, "emergency");

  const look = await make("allows");
  await look.restore();
  look.hook.on = true;
  assert.deepEqual((await look.controller.look()).proposals, []);
  assert.ok(!look.world.events.some((e) => e.happened.kind === "proposed"));

  const act = await make("append");
  await act.restore();
  const [proposal] = (await act.controller.look()).proposals;
  act.hook.on = true;
  assert.equal(await act.controller.rehearse(proposal!.id), "emergency");
  assert.deepEqual([act.world.ran.length, act.world.leases.size], [0, 0]);
  assert.deepEqual(act.controller.status(owner).uncertain, []);
});

test("it does not start after a change of policy, nor look with an expired rule", async () => {
  const { controller, world, restart } = await start();
  await controller.stop(observer);
  world.revisions = { ...world.revisions, policyDigest: sha256("new") };
  await assert.rejects(restart(), refusal("conflict", /changed/));
  const expiresAt = "2026-01-01T00:01:00.000Z";
  const list = syntheticAllowlist([syntheticRule({ expiresAt })]);
  const short = await start((w) => (w.value = 1), list);
  short.clock.advance(MINUTE);
  assert.equal((await short.controller.look()).stopped, "stale_approval");
});

test("a stop during a look throws its proposals away", async () => {
  const { controller, world } = await start();
  const fine = world.ports().signals;
  world.readings = async () => {
    world.readings = null;
    await controller.stop(observer);
    return [...(await fine([syntheticRule()], AbortSignal.abort()))];
  };
  assert.deepEqual(await controller.look(), { proposals: [], unknown: 0, stopped: "emergency" });
});

test("a revoked rule is gone for good, the others stay", async () => {
  const second = syntheticRule({ id: "other_queue", target: { ...TARGET, alias: "mail" } });
  const list = syntheticAllowlist([syntheticRule(), second]);
  const { controller, world, clock } = await start(undefined, list);
  const first = (await controller.look()).proposals;
  assert.equal(first.length, 2);
  await assert.rejects(controller.revoke(observer, "nothing"), refusal("not_found"));
  await controller.revoke(observer, "resume_queue");
  await assert.rejects(controller.rehearse(first[0]!.id), refusal("policy_denied"));
  clock.advance(30 * MINUTE);
  assert.deepEqual(
    (await controller.look()).proposals.map((p) => p.ruleId),
    ["other_queue"],
  );
  const again = new ShadowController(world.ports(), list, world.events);
  assert.deepEqual(again.status(owner).revokedRules, ["resume_queue"]);
});

test("a restarted process is stopped and remembers budgets, uses and uncertain actions", async () => {
  const { controller, world, list } = await start();
  const [proposal] = (await controller.look()).proposals;
  world.run = () => Promise.reject(new Error("the process died"));
  await controller.rehearse(proposal!.id);
  const again = new ShadowController(world.ports(), list, structuredClone(world.events));
  const { stopped, uncertain, stopRef } = again.status(owner);
  assert.deepEqual([stopped, uncertain], ["restarted", [proposal!.id]]);
  assert.equal(await again.reconcile(owner), true);
  await again.restore(owner, stopRef!);
  assert.equal((await again.look()).proposals.length, 0, "the rule still rests");
  await assert.rejects(again.rehearse(proposal!.id), refusal("conflict"));
  const edited = world.events.filter((e) => e.happened.kind !== "rehearsal_started");
  assert.throws(() => new ShadowController(world.ports(), list, edited), /not intact/);
});

test("another project has no say", async () => {
  const { controller, world } = await start();
  const other = person(OWNER, { projectKey: "borealis" });
  assert.throws(() => controller.status(other), refusal("policy_denied"));
  await assert.rejects(controller.stop(other), refusal("policy_denied"));
  await assert.rejects(controller.revoke(other, "resume_queue"), refusal("policy_denied"));
  await assert.rejects(controller.reconcile(other), refusal("policy_denied"));
  await assert.rejects(controller.restore(other, "stop"), refusal("policy_denied"));
  const foreign = { ...syntheticAllowlist(), projectKey: "borealis" };
  assert.throws(() => new ShadowController(world.ports(), foreign), refusal("policy_denied"));
  const live = { ...world.ports(), rehearsal: { ...world.ports().rehearsal, synthetic: false } };
  assert.throws(
    () => new ShadowController(live as never, syntheticAllowlist()),
    refusal("operation_disabled"),
  );
});

test("a list holds exact, low-risk, short-lived rules and cannot be edited later", () => {
  const riskOf = new SyntheticWorld(new VirtualClock()).ports().riskOf;
  const parse = (fields: object, more: object = {}) =>
    parseAllowlist({ ...syntheticAllowlist([syntheticRule(fields)]), ...more }, riskOf);
  assert.throws(() => parse({ operationId: "zone.delete" }), refusal("policy_denied", /person/));
  assert.throws(() => parse({ operationId: "unheard.of" }), refusal("policy_denied", /person/));
  assert.throws(
    () => parse({ target: { ...TARGET, environment: "production" } }),
    refusal("policy_denied", /preview/),
  );
  for (const bad of [
    { operationId: "preview.*" },
    { target: { ...TARGET, alias: "*" } },
    { budget: 0 },
    { budget: 1.5 },
    { cooldownMs: 0 },
    { threshold: null },
    { expiresAt: null },
    { note: "please allow" },
  ])
    assert.throws(() => parse(bad), refusal("invalid_request"), JSON.stringify(bad));
  assert.throws(() => parse({}, { rules: [] }), refusal("invalid_request"));
  const twin = [syntheticRule(), syntheticRule({ id: "same_thing" })];
  assert.throws(() => parse({}, { rules: twin }), refusal("invalid_request", /same thing/));
  assert.throws(
    () => parse({}, { rules: [twin[0], twin[0]] }),
    refusal("invalid_request", /twice/),
  );

  const mine = structuredClone(syntheticAllowlist());
  const list = parseAllowlist(mine, riskOf);
  Object.assign(mine.rules[0]!, { budget: 100 });
  assert.equal(list.rules[0]!.budget, 3);
  assert.throws(() => Object.assign(list.rules[0]!, { budget: 100 }), TypeError);
  const names = Object.getOwnPropertyNames(ShadowController.prototype).sort();
  assert.deepEqual(names, [
    ...["constructor", "look", "reconcile", "rehearse", "restore", "revoke"],
    ...["status", "stop", "watch"],
  ]);
});

test("thirty days in shadow give proposals and no action", async () => {
  const { controller, clock, world } = await start((w) => (w.value = 1));
  const days = 31;
  const from = clock.now();
  // One incident of half an hour a day.
  const fine = world.ports().signals;
  world.readings = async () => {
    world.value = (clock.now() - from) % DAY < 30 * MINUTE ? 500 : 1;
    const own = world.readings;
    world.readings = null;
    const readings = [...(await fine([syntheticRule()], AbortSignal.abort()))];
    world.readings = own;
    return readings;
  };
  const end = new AbortController();
  clock.after(days * DAY, () => {
    end.abort();
  });
  assert.equal(await clock.drive(controller.watch(15 * MINUTE, end.signal)), "ended");
  const proposed = world.events.flatMap((e) =>
    e.happened.kind === "proposed" ? [e.happened.proposal.id] : [],
  );
  assert.deepEqual([proposed.length, world.ran.length, clock.pending], [days, 0, 0]);
  const labels = proposed.slice(1).map((proposalId, i) => ({ proposalId, correct: i > 0 }));
  const report = shadowReport("atlas", world.events, labels, 15 * MINUTE);
  assert.equal(report.unbrokenDays, 30);
  assert.deepEqual([report.correct, report.wrong, report.unlabelled], [days - 2, 1, 1]);
  assert.equal(report.looks, days * 96);
  // A missing hour in the middle starts the count again.
  const gap = world.events.filter((e) => {
    const age = Date.parse(e.at) - from;
    return age < 10 * DAY || age > 10 * DAY + 60 * MINUTE;
  });
  assert.equal(shadowReport("atlas", resealed(gap), labels, 15 * MINUTE).unbrokenDays, 20);
});

test("twenty stops and restores leave no timer and no lease", async () => {
  const { controller, clock, world, restart } = await start((w) => (w.value = 1));
  for (let drill = 0; drill < 20; drill++) {
    const watching = controller.watch(MINUTE, new AbortController().signal);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(clock.pending, 1);
    await controller.stop(observer);
    assert.equal(await watching, "emergency");
    assert.equal(clock.pending, 0);
    await restart();
  }
  const events: readonly AutonomyEvent[] = world.events;
  const { stops, restores } = shadowReport("atlas", events, [], MINUTE);
  assert.deepEqual([stops, restores, world.leases.size], [{ emergency: 20 }, 21, 0]);
  await assert.rejects(
    controller.watch(10, new AbortController().signal),
    refusal("invalid_request"),
  );
});
