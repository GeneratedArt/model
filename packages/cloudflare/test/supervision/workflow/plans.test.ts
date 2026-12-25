import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ChangeKind,
  JsonObject,
  Observer,
  StepDraft,
} from "../../../src/change/planner/index.ts";
import {
  type ApprovalBinding,
  ConnectorError,
  type Context,
} from "../../../src/core/contracts/index.ts";
import { fixtureContext, fixtureRef } from "../../../src/core/fixtures/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import {
  bindingOf,
  plannedChanges,
  planRefOf,
  Workflow,
  workflowAdapters,
} from "../../../src/supervision/workflow/index.ts";
import {
  syntheticDiagnosis,
  syntheticIncident,
  syntheticPlan,
  syntheticPorts,
} from "../../../src/supervision/workflow/synthetic.ts";
import type { AdmittedCall } from "../../../src/mcp/registry/index.ts";
import { type Fault, FixtureCloud, setup } from "../../change/support/cloud.ts";

// The planner, its executor and the transport are the real ones. The provider is a fixture.

const queue = fixtureRef({ kind: "queue", alias: "render", environment: "preview" });
const other = fixtureRef({ kind: "queue", alias: "spare", environment: "preview" });
const PATCH = "PATCH /accounts";
const as = (role: string, fields: Partial<Context> = {}) =>
  fixtureContext({
    ...{ principalId: `agent:${role}`, environment: "preview" },
    ...{ deadline: "2026-01-01T02:00:00.000Z", ...fields },
  });

/** Queues that work, but not well. */
const sick = new Set<string>();
const settings: Observer = async (reader, target) => {
  const { settings: now } = (await reader.read("queues.get", target)) as { settings: JsonObject };
  return {
    state: { delay: now["delivery_delay"]!, keep: now["message_retention_period"]! },
    problem: sick.has(target.alias) ? "it is slow" : null,
  };
};
const NAMES = { delay: "delivery_delay", keep: "message_retention_period" } as const;
const step = (
  field: keyof typeof NAMES,
  value: number,
  before: number,
  target = queue,
  fields: Partial<StepDraft> = {},
): StepDraft => {
  const call = (to: number) => ({
    ...{ operationId: "queues.update", target, params: {}, files: [] as const },
    ...{ body: { settings: { [NAMES[field]]: to } }, observer: "settings" },
    ...{ expected: { [field]: to }, summary: `${field} ${to}`, notes: [] },
  });
  const { notes: _, ...forward } = call(value);
  return { ...forward, id: field, recoverability: "reversible", recovery: call(before), ...fields };
};
const kind = (name: string, steps: readonly StepDraft[]): ChangeKind => ({
  ...{ kind: name, targetKind: "queue", observers: { settings }, baseline: "settings" },
  spec: { type: "object", additionalProperties: false, required: [], properties: {} },
  plan: () =>
    Promise.resolve({
      ...{ steps, recoveryLimits: [] },
      impact: { affects: [], notes: [], quota: null, cost: null },
    }),
});
const KINDS = [
  kind("queue.both", [step("delay", 5, 0), step("keep", 90, 60)]),
  kind("queue.elsewhere", [step("delay", 5, 0), step("keep", 90, 60, other)]),
  kind("queue.risky", [step("delay", 5, 0, queue, { risk: "HIGH" })]),
  kind("queue.final", [
    step("delay", 5, 0, queue, { recoverability: "forward_only", recovery: null }),
  ]),
];

function world() {
  const start = () => ({ delivery_delay: 0, message_retention_period: 60 });
  const queues: Record<string, ReturnType<typeof start>> = { q1: start(), q2: start() };
  const show = (id = "") => ({ queue_id: id, settings: { ...queues[id] } });
  const cloud = new FixtureCloud({
    "GET /accounts/*/queues": () => Object.keys(queues).map(show),
    "GET /accounts/*/queues/*": ({ match }) => show(match[1]),
    "PATCH /accounts/*/queues/*": ({ match, body }) => {
      Object.assign(queues[match[1] ?? ""]!, (body as { settings: object }).settings);
      return show(match[1]);
    },
  });
  const w = setup(KINDS, cloud, { environment: "preview" });
  w.directory.add("atlas", queue, "queue_id", "q1").add("atlas", other, "queue_id", "q2");
  const parts = syntheticPorts(w.clock);
  const { planner, journal, client, approvals, directory, artifacts, audit, clock } = w;
  const changes = plannedChanges({
    ...{ planner, journal, mutations: client, approvals, directory, artifacts, audit, clock },
    manifestDigest: MANIFEST.digest,
  });
  const ports = {
    ...{ ...parts.ports, changes },
    riskOf: (id: string) => (id === "queues.update" ? ("DEV_WRITE" as const) : null),
  };
  const flow = new Workflow(ports);
  const { drive } = { drive: <T>(work: Promise<T>) => clock.drive(work) };

  const cloudPlan = async (name = "queue.both", context = as("planner"), target = queue) => {
    const { baselineRef } = await drive(planner.baseline(context, name, target));
    const intent = { changeKind: name, target, desiredSpec: {}, baselineRef, findingRef: null };
    return (await drive(planner.plan(context, intent))).ref;
  };
  const input = (ref: string, fields = {}) =>
    syntheticPlan({ cloudPlan: ref, steps: [], recovery: [], ...fields });
  const diagnosed = async () => {
    const incident = syntheticIncident(clock.now(), { resource: queue });
    const { id } = await flow.open(as("observer"), incident);
    const receipts = incident.evidence.map((e) => e.digest);
    await flow.diagnose(as("observer"), id, syntheticDiagnosis(receipts));
    return id;
  };
  const reviewed = async (ref?: string) => {
    const id = await diagnosed();
    await flow.plan(as("planner"), id, input(ref ?? (await cloudPlan())));
    await flow.takeBranch(as("executor"), id);
    const { changeDigest } = await flow.submit(as("executor"), id);
    const checks = ["unit", "types"].map((name) => ({ name, status: "passed" as const }));
    const review = { verdict: "approve" as const, changeDigest: changeDigest!, checks };
    await flow.review(as("reviewer"), id, review);
    return id;
  };
  let count = 0;
  const approve = (id: string, from = flow) => {
    const binding = from.approvalFor(as("planner"), id, "");
    const approvalRef = `apr_${++count}`;
    approvals.allow({ approvalRef, binding });
    return { approvalRef, expiresAt: binding.expiresAt, binding };
  };
  const run = (id: string, approval = approve(id), signal?: AbortSignal) =>
    drive(flow.execute(as("executor"), id, approval, signal));
  const now = () => [queues["q1"]!.delivery_delay, queues["q1"]!.message_retention_period];
  return {
    ...{ ...parts, w, cloud, queues, clock, approvals, changes, ports, flow, drive, now },
    ...{ cloudPlan, input, diagnosed, reviewed, approve, run },
  };
}
const brief = ({ state, reason }: { state: string; reason: string | null }) => [state, reason];
const rejects = (promise: Promise<unknown>, code: string, reason?: RegExp) =>
  assert.rejects(promise, (error) => {
    assert.ok(error instanceof ConnectorError, String(error));
    assert.equal(error.code, code, error.message);
    if (reason) assert.match(error.reason, reason);
    return true;
  });

test("a whole cloud plan is reviewed, approved as it is and carried out by the planner", async () => {
  const t = world();
  const ref = await t.cloudPlan();
  const id = await t.reviewed(ref);
  const { binding, ...approval } = t.approve(id);
  const plan = t.changes.load(as("planner"), ref)!.plan;
  assert.deepEqual([binding.planDigest, binding.expiresAt], [plan.digest, plan.expiresAt]);
  // The exact values are approved, not the names of two operations.
  assert.equal(new Set(binding.steps.map((s) => s.requestDigest)).size, 2);
  assert.match(t.flow.draft(as("planner"), id).body, new RegExp(`${ref}[^]*queues\\.update`));
  const end = await t.run(id, { ...approval, binding });
  assert.deepEqual(brief(end), ["resolved", "checks_passed"]);
  assert.deepEqual(t.now(), [5, 90]);
  assert.deepEqual(t.executor.ran, [], "no step goes around the planner");
  assert.equal(t.cloud.changes.length, 2);
});

test("the way back is a plan of its own, with an approval of its own", async () => {
  const t = world();
  t.executor.checks.set("steps:smoke", "failed");
  const id = await t.reviewed();
  const first = t.approve(id);
  assert.deepEqual(brief(await t.run(id, first)), ["recovery_needed", "check_failed"]);
  assert.deepEqual(t.now(), [5, 90], "nothing is undone without a person");
  await rejects(t.run(id, first), "conflict");
  await rejects(t.flow.planRecovery(as("executor"), id), "policy_denied");

  const planned = await t.drive(t.flow.planRecovery(as("planner"), id));
  assert.equal(planned.state, "recovery_planned");
  assert.match(planned.recoveryRef ?? "", /^pln_/);
  assert.equal(t.cloud.changes.length, 2);
  await rejects(t.run(id, first), "approval_invalid");
  assert.equal(t.flow.list(as("planner"))[0]?.state, "recovery_planned");

  const second = t.approve(id);
  assert.notEqual(second.binding.planDigest, first.binding.planDigest);
  assert.deepEqual(brief(await t.run(id, second)), ["recovered", "previous_state_restored"]);
  assert.deepEqual(t.now(), [0, 60]);
});

test("the workflow takes only a cloud plan that fits the incident and its author", async () => {
  const t = world();
  const id = await t.diagnosed();
  const ref = await t.cloudPlan();
  const plan = (one: string, fields = {}) => t.flow.plan(as("planner"), id, t.input(one, fields));
  const { steps, recovery } = syntheticPlan();
  await rejects(plan(ref, { steps }), "invalid_request", /come from/);
  await rejects(plan(ref, { recovery }), "invalid_request", /come from/);
  await rejects(plan(ref, { risk: "HIGH" }), "policy_denied", /another risk/);
  await rejects(plan(`pln_${"0".repeat(32)}`), "not_found");
  await rejects(plan(await t.cloudPlan("queue.risky")), "policy_denied", /another risk/);
  await rejects(plan(await t.cloudPlan("queue.final")), "policy_denied", /no way back/);
  await rejects(plan(await t.cloudPlan("queue.elsewhere")), "policy_denied", /another resource/);
  await rejects(plan(await t.cloudPlan("queue.both", as("observer"))), "policy_denied", /else/);
  await rejects(plan("pln_x"), "invalid_request");
  assert.equal(t.flow.list(as("planner"))[0]?.state, "diagnosed");

  const none = new Workflow({ ...t.ports, changes: null }, t.log.events);
  await rejects(none.plan(as("planner"), id, t.input(ref)), "operation_disabled");
  const live = { ...t.changes, synthetic: false as true };
  const real = new Workflow({ ...t.ports, changes: live }, t.log.events);
  await rejects(real.plan(as("planner"), id, t.input(ref)), "operation_disabled");

  const observed = {
    ...t.changes,
    load: (...args: Parameters<typeof t.changes.load>) => {
      const stored = t.changes.load(...args)!;
      return { ...stored, plan: { ...stored.plan, evidenceClass: "observed" as const } };
    },
  };
  const measured = new Workflow({ ...t.ports, changes: observed }, t.log.events);
  await rejects(measured.plan(as("planner"), id, t.input(ref)), "operation_disabled");
  assert.equal(t.changes.load(as("planner", { environment: "development" }), ref), null);
  assert.equal(t.changes.load(as("planner", { projectKey: "borealis" }), ref), null);

  const late = world();
  const old = await late.cloudPlan();
  late.clock.advance(3_600_000);
  const again = late.flow.plan(as("planner"), await late.diagnosed(), late.input(old));
  await rejects(again, "stale_state", /cloud plan has expired/);
});

test("a plan that was tried, or that undoes another, starts no change", async () => {
  const t = world();
  const ref = await t.cloudPlan();
  const { id, state } = await t.run(await t.reviewed(ref));
  assert.equal(state, "resolved");
  const undo = await t.drive(t.changes.planRecovery(as("planner"), ref));
  const next = await t.diagnosed();
  assert.notEqual(next, id);
  const plan = (one: string) => t.flow.plan(as("planner"), next, t.input(one));
  await rejects(plan(ref), "conflict", /tried before/);
  await rejects(plan(undo.ref), "invalid_request", /undoes another/);
});

test("a refusal before the first request leaves the change as it was", async () => {
  const t = world();
  const id = await t.reviewed();
  const good = t.approve(id);
  await rejects(t.run(id, { ...good, approvalRef: "apr_made_up" }), "approval_invalid");
  assert.deepEqual(brief(t.flow.list(as("planner"))[0]!), ["reviewed", null]);
  assert.equal(t.flow.list(as("planner"))[0]?.attemptRef, null);
  // Somebody changed the queue since the plan was made.
  t.queues["q1"]!.delivery_delay = 3;
  await rejects(t.run(id, good), "stale_state");
  assert.deepEqual(t.cloud.changes, []);
  t.queues["q1"]!.delivery_delay = 0;
  assert.equal((await t.run(id, good)).state, "resolved");
});

test("every end of the planner has one end here", async () => {
  const faults: [Fault[], string, string, number][] = [
    [[{ on: PATCH, kind: "status", status: 400 }], "needs_person", "nothing_in_place", 1],
    [
      [{ on: PATCH, kind: "status", status: 400, skip: 1 }],
      ...(["recovery_needed", "change_incomplete", 2] as const),
    ],
    [[{ on: PATCH, kind: "lost_before" }], "needs_person", "step_result_unknown", 1],
    // The answer was lost, but reading back shows the effect.
    [[{ on: PATCH, kind: "lost_after" }], "resolved", "checks_passed", 2],
  ];
  for (const [list, state, reason, sent] of faults) {
    const t = world();
    const id = await t.reviewed();
    t.cloud.faults.push(...list);
    assert.deepEqual(brief(await t.run(id)), [state, reason]);
    assert.equal(t.cloud.changes.length, sent);
  }
});

test("a stop holds back the next request", async () => {
  const t = world();
  const id = await t.reviewed();
  t.cloud.faults.push({ on: PATCH, kind: "run", run: () => t.flow.stop(as("observer"), id) });
  assert.deepEqual(brief(await t.run(id)), ["recovery_needed", "stopped"]);
  assert.deepEqual(t.now(), [5, 60]);
  // A new run is not stopped by the old signal.
  await t.drive(t.flow.planRecovery(as("planner"), id));
  assert.equal((await t.run(id)).state, "recovered");
  assert.deepEqual(t.now(), [0, 60]);
});

test("a run that hangs does not take the stop away from the next one", async () => {
  const t = world();
  const ref = await t.cloudPlan();
  const binding = bindingOf(t.changes.load(as("planner"), ref)!);
  t.approvals.allow({ approvalRef: "apr_two", binding });
  const use = { planRef: ref, approvalRef: "apr_two" };
  const { approvals } = t;
  const consume = approvals.consume.bind(approvals);
  const hanging = new Set<string>();
  approvals.consume = () => {
    hanging.add("first");
    return new Promise(() => undefined);
  };
  const soon = as("executor", { deadline: new Date(t.clock.now() + 60_000).toISOString() });
  void t.changes.execute(soon, use, new AbortController().signal);
  while (hanging.size === 0) await new Promise(setImmediate);
  approvals.consume = consume;
  t.clock.advance(91_000);

  const stop = new AbortController();
  const run = () => {
    stop.abort();
  };
  t.cloud.faults.push({ on: PATCH, kind: "run", run });
  const { status } = await t.drive(t.changes.execute(as("executor"), use, stop.signal));
  assert.equal(status, "recovery_required");
  assert.deepEqual(t.now(), [5, 60]);
});

test("a plan that another executor holds is not called unstarted", async () => {
  const t = world();
  const id = await t.reviewed();
  const busy = {
    ...t.changes,
    execute: () => Promise.reject(new ConnectorError("conflict", "another executor has it")),
  };
  const flow = new Workflow({ ...t.ports, changes: busy }, t.log.events);
  await rejects(flow.execute(as("executor"), id, t.approve(id)), "conflict");
  assert.equal(flow.list(as("planner"))[0]?.state, "executing");
  assert.equal((await t.drive(flow.settle(as("executor"), id))).state, "reviewed");
});

test("a stop before the first request does not use the approval up", async () => {
  const t = world();
  const id = await t.reviewed();
  const approval = t.approve(id);
  const stop = () => t.flow.stop(as("observer"), id);
  t.cloud.faults.push({ on: "GET /accounts", kind: "run", run: stop });
  await rejects(t.run(id, approval), "approval_invalid");
  assert.equal(t.flow.list(as("planner"))[0]?.state, "reviewed");
  assert.deepEqual(t.cloud.changes, []);
  assert.equal((await t.run(id, approval)).state, "resolved");

  // Also one that comes while the approval is being read again.
  const during = world();
  const other = await during.reviewed();
  let asked = 0;
  during.approvals.onAsk = () => (asked += 1) === 2 && during.flow.stop(as("observer"), other);
  const end = await during.run(other);
  assert.deepEqual(brief(end), ["needs_person", "nothing_in_place"]);
  assert.deepEqual(during.cloud.changes, []);
});

test("a way back that is not there or fails goes to a person", async () => {
  const start = async () => {
    const t = world();
    t.executor.checks.set("steps:smoke", "failed");
    const id = await t.reviewed();
    await t.run(id);
    return { t, id, plan: () => t.drive(t.flow.planRecovery(as("planner"), id)) };
  };
  const changed = await start();
  changed.t.queues["q1"]!.delivery_delay = 77;
  assert.deepEqual(brief(await changed.plan()), ["needs_person", "recovery_not_possible"]);
  assert.equal(changed.t.queues["q1"]!.delivery_delay, 77);

  const failing = await start();
  await failing.plan();
  failing.t.cloud.faults.push({ on: PATCH, kind: "status", status: 400 });
  assert.deepEqual(brief(await failing.t.run(failing.id)), ["needs_person", "recovery_failed"]);

  const bad = await start();
  bad.t.executor.checks.set("recovery:smoke", "failed");
  await bad.plan();
  assert.deepEqual(brief(await bad.t.run(bad.id)), ["needs_person", "recovery_failed"]);

  const slow = await start();
  await slow.plan();
  sick.add(queue.alias);
  const end = await slow.t.run(slow.id).finally(() => sick.clear());
  assert.deepEqual(brief(end), ["needs_person", "restored_not_healthy"]);
  assert.deepEqual(slow.t.now(), [0, 60]);

  // One that has expired is planned again.
  const late = await start();
  const { recoveryRef } = await late.plan();
  late.t.clock.advance(3_600_000);
  assert.throws(() => late.t.approve(late.id), /expired/);
  assert.notEqual((await late.plan()).recoveryRef, recoveryRef);
  assert.equal((await late.t.run(late.id)).state, "recovered");
});

test("after a crash the planner says what happened, and nothing is sent twice", async () => {
  const crashAt = async (kindOf: string, during: "steps" | "recovery" = "steps") => {
    const t = world();
    t.executor.checks.set("steps:smoke", during === "recovery" ? "failed" : "passed");
    const id = await t.reviewed();
    if (during === "recovery") {
      await t.run(id);
      await t.drive(t.flow.planRecovery(as("planner"), id));
    }
    await t.run(id);
    const cut = t.log.events.findLastIndex((e) => e.happened.kind === kindOf);
    const after = new Workflow(t.ports, t.log.events.slice(0, cut + 1));
    const sent = t.cloud.changes.length;
    const end = await t.drive(after.settle(as("executor"), id));
    assert.equal(t.cloud.changes.length, sent);
    return brief(end);
  };
  assert.deepEqual(await crashAt("execution_started"), ["resolved", "checks_passed"]);
  assert.deepEqual(await crashAt("checked"), ["resolved", "checks_passed"]);
  const back = ["recovered", "previous_state_restored"];
  assert.deepEqual(await crashAt("execution_started", "recovery"), back);

  // The process ended before the planner had begun.
  const t = world();
  const id = await t.reviewed();
  const approval = t.approve(id);
  const dying = { ...t.changes, execute: () => new Promise<never>(() => undefined) };
  const first = new Workflow({ ...t.ports, changes: dying }, t.log.events);
  void first.execute(as("executor"), id, approval);
  while (t.log.events.at(-1)?.happened.kind !== "execution_started") await Promise.resolve();
  const second = new Workflow(t.ports, t.log.events);
  assert.equal((await t.drive(second.settle(as("executor"), id))).state, "reviewed");
  assert.deepEqual(t.cloud.changes, []);
  assert.equal((await t.drive(second.execute(as("executor"), id, approval))).state, "resolved");
});

test("the tool runs the plan and its way back, and calls neither done too early", async () => {
  const t = world();
  t.executor.checks.set("steps:smoke", "failed");
  const id = await t.reviewed();
  const ends = new Map<string, ApprovalBinding>();
  const tools = workflowAdapters(
    t.flow,
    () => t.clock.now(),
    (ref) => ends.get(ref)?.expiresAt ?? null,
  );
  const call = () => {
    const { approvalRef, binding } = t.approve(id);
    ends.set(approvalRef, binding);
    const planRef = planRefOf(t.flow.list(as("planner"))[0]!.planDigest!);
    const admitted = { context: as("executor"), input: { planRef, approvalRef } };
    const signal = new AbortController().signal;
    return t.drive(tools["execute_remediation"]!(admitted as unknown as AdmittedCall, signal));
  };
  assert.equal((await call()).error?.code, "mutation_uncertain");
  await t.drive(t.flow.planRecovery(as("planner"), id));
  assert.equal(((await call()).data as { state?: string } | null)?.state, "recovered");
});
