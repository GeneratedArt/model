import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { ConnectorError, type Context } from "../../../src/core/contracts/index.ts";
import { fixtureContext, VirtualClock } from "../../../src/core/fixtures/index.ts";
import {
  changeDigestOf,
  draftDigestOf,
  evidenceRefOf,
  type IssuePort,
  orchestratorBranches,
  inert,
  planRefOf,
  type Review,
  Workflow,
  workflowAdapters,
  type WorkflowPorts,
} from "../../../src/supervision/workflow/index.ts";
import {
  RESOURCE,
  syntheticDiagnosis,
  syntheticIncident,
  syntheticPlan,
  syntheticPorts,
} from "../../../src/supervision/workflow/synthetic.ts";
import { Bench, PASS, write } from "../../../../orchestrator/test/support.ts";
import type { AdmittedCall } from "../../../src/mcp/registry/index.ts";

const EXPIRES = "2026-01-01T00:30:00.000Z";
const OWNER = "human:owner";
const as = (role: string, fields: Partial<Context> = {}) =>
  fixtureContext({
    ...{ principalId: `agent:${role}`, environment: "preview" },
    ...{ deadline: "2026-01-01T02:00:00.000Z", ...fields },
  });
const passed: Review["checks"] = [
  { name: "unit", status: "passed" },
  { name: "types", status: "passed" },
];

function setUp(edits: Partial<WorkflowPorts> = {}) {
  const clock = new VirtualClock();
  const parts = syntheticPorts(clock);
  const ports = { ...parts.ports, ...edits };
  const flow = new Workflow(ports);
  const receipts = syntheticIncident(clock.now()).evidence.map((e) => e.digest);
  const to = {
    open: () => flow.open(as("observer"), syntheticIncident(clock.now())),
    diagnosed: async () =>
      flow.diagnose(as("observer"), (await to.open()).id, syntheticDiagnosis(receipts)),
    planned: async (plan = syntheticPlan()) =>
      flow.plan(as("planner"), (await to.diagnosed()).id, plan),
    submitted: async (plan = syntheticPlan()) => {
      const { id } = await to.planned(plan);
      await flow.takeBranch(as("executor"), id);
      return flow.submit(as("executor"), id);
    },
    reviewed: async (plan = syntheticPlan()) => {
      const { id, changeDigest } = await to.submitted(plan);
      const review = { verdict: "approve", changeDigest: changeDigest!, checks: passed } as const;
      return flow.review(as("reviewer"), id, review);
    },
    approved: async () => {
      const { id } = await to.reviewed();
      const binding = flow.approvalFor(as("planner"), id, EXPIRES);
      const approval = { approvalRef: parts.approvals.give(OWNER, binding), expiresAt: EXPIRES };
      return { id, approval, run: () => flow.execute(as("executor"), id, approval) };
    },
  };
  return { ...parts, ports, clock, flow, to, receipts };
}

const rejects = (promise: Promise<unknown>, code: string, reason?: RegExp) =>
  assert.rejects(promise, (error) => {
    assert.ok(error instanceof ConnectorError, String(error));
    assert.equal(error.code, code, error.message);
    if (reason) assert.match(error.reason, reason);
    return true;
  });

test("one preview incident goes from its first receipt to a checked repair", async () => {
  const { to, executor, log, flow } = setUp();
  const { id, run } = await to.approved();
  const end = await run();
  assert.deepEqual([end.state, end.reason], ["resolved", "checks_passed"]);
  assert.deepEqual(executor.ran, ["preview.version.select", "preview.settings.update"]);
  assert.deepEqual(
    log.events.map((e) => [e.principalId.slice(6), e.happened.kind]),
    [
      ["observer", "opened"],
      ["observer", "diagnosed"],
      ["planner", "planned"],
      ["executor", "branch_taken"],
      ["executor", "submitted"],
      ["reviewer", "reviewed"],
      ["executor", "execution_started"],
      ["executor", "step_started"],
      ["executor", "step_ended"],
      ["executor", "step_started"],
      ["executor", "step_ended"],
      ["executor", "checked"],
      ["executor", "ended"],
    ],
  );
  assert.equal(flow.list(as("observer")).length, 1);
  await rejects(run(), "conflict");
  assert.equal(id, end.id);
});

test("a failed check after the change leads back to the earlier state", async () => {
  const { to, executor } = setUp();
  executor.checks.set("steps:smoke", "failed");
  const end = await (await to.approved()).run();
  assert.deepEqual([end.state, end.reason], ["recovered", "previous_state_restored"]);
  assert.deepEqual(executor.ran.slice(2), ["preview.settings.restore", "preview.version.restore"]);
});

test("a failed step undoes only the steps before it", async () => {
  const { to, executor } = setUp();
  executor.faults.set("preview.settings.update", "failed");
  assert.equal((await (await to.approved()).run()).state, "recovered");
  assert.deepEqual(executor.ran, [
    "preview.version.select",
    "preview.settings.update",
    "preview.version.restore",
  ]);
});

test("what is not known goes to a person and is never repeated", async () => {
  for (const [prepare, reason, count] of [
    [(e) => e.faults.set("preview.version.select", "unknown"), "step_result_unknown", 1],
    [(e) => e.checks.set("steps:smoke", "unknown"), "check_not_known", 2],
    [(e) => e.checks.set("steps:smoke", "skipped"), "check_not_known", 2],
  ] as [(e: ReturnType<typeof setUp>["executor"]) => void, string, number][]) {
    const { to, executor } = setUp();
    prepare(executor);
    const end = await (await to.approved()).run();
    assert.deepEqual([end.state, end.reason, executor.ran.length], ["needs_person", reason, count]);
  }
  // The answer was lost, but reading back shows that the step took effect.
  const { to, executor } = setUp();
  executor.faults.set("preview.version.select", "lost");
  assert.equal((await (await to.approved()).run()).state, "resolved");
  assert.equal(executor.ran.length, 2);
});

test("a recovery that fails is not called recovered", async () => {
  for (const prepare of [
    (e: ReturnType<typeof setUp>["executor"]) => e.checks.set("recovery:smoke", "failed"),
    (e: ReturnType<typeof setUp>["executor"]) => e.faults.set("preview.settings.restore", "failed"),
  ]) {
    const { to, executor } = setUp();
    executor.checks.set("steps:smoke", "failed");
    prepare(executor);
    const end = await (await to.approved()).run();
    assert.deepEqual([end.state, end.reason], ["needs_person", "recovery_failed"]);
  }
});

test("the same trouble twice is one proposal, and keeps its issue", async () => {
  const { flow, clock, to } = setUp();
  const incident = syntheticIncident(clock.now());
  const both = await Promise.all([
    flow.open(as("observer"), incident),
    flow.open(as("observer"), { ...incident, existingIssue: 12 }),
  ]);
  assert.deepEqual(new Set(both.map((i) => i.id)).size, 1);
  assert.equal(flow.list(as("observer")).length, 1);
  const third = await flow.open(as("observer"), { ...incident, existingIssue: 99 });
  assert.deepEqual([third.sightings, third.existingIssue], [3, 12]);
  assert.equal(flow.draft(as("planner"), third.id).existingIssue, 12);
  const other = { ...incident, fingerprint: sha256("other") };
  assert.notEqual((await flow.open(as("observer"), other)).id, third.id);
  // Submitting twice changes nothing either.
  const again = setUp();
  const first = await again.to.submitted();
  const events = again.log.events.length;
  assert.deepEqual(await again.flow.submit(as("executor"), first.id), first);
  assert.equal(again.log.events.length, events);
  assert.ok(to);
});

test("trouble that returns after its end is a new incident that names the old one", async () => {
  const { flow, clock, to } = setUp();
  const { id, run } = await to.approved();
  await flow.open(as("observer"), { ...syntheticIncident(clock.now()), existingIssue: 7 });
  await run();
  const next = await flow.open(as("observer"), syntheticIncident(clock.now()));
  assert.deepEqual([next.follows, next.existingIssue, next.state], [id, 7, "open"]);
});

test("nobody does the work of two roles", async () => {
  const { flow, to, executor, clock } = setUp();
  await rejects(flow.open(as("planner"), syntheticIncident(clock.now())), "policy_denied", /role/);
  await rejects(flow.open(as("nobody"), syntheticIncident(clock.now())), "policy_denied");
  const { id, changeDigest } = await to.submitted();
  const review = { verdict: "approve", changeDigest: changeDigest!, checks: passed } as const;
  for (const role of ["observer", "planner", "executor"])
    await rejects(flow.review(as(role), id, review), "policy_denied");
  await flow.review(as("reviewer"), id, review);
  const approval = { approvalRef: "apr_1", expiresAt: EXPIRES };
  await rejects(flow.execute(as("reviewer"), id, approval), "policy_denied");
  assert.equal(executor.ran.length, 0);
});

test("a principal whose role was changed cannot review its own part", async () => {
  let role = "executor";
  const parts = setUp({
    roleOf: ({ principalId }) =>
      (principalId === "agent:executor" ? role : principalId.slice(6)) as "executor",
  });
  const { id, changeDigest } = await parts.to.submitted();
  role = "reviewer";
  const review = { verdict: "approve", changeDigest: changeDigest!, checks: passed } as const;
  await rejects(parts.flow.review(as("executor"), id, review), "policy_denied", /had a part/);
});

test("a review needs every check, passed, and the exact change", async () => {
  const { flow, to, branches } = setUp();
  const { id, changeDigest } = await to.submitted();
  const digest = changeDigest!;
  const attempt = (checks: Review["checks"], changeDigest = digest) =>
    flow.review(as("reviewer"), id, { verdict: "approve", changeDigest, checks });
  await rejects(attempt([]), "conflict", /checks/);
  await rejects(attempt(passed.slice(0, 1)), "conflict", /checks/);
  for (const status of ["failed", "skipped", "unknown"] as const) {
    await rejects(attempt([passed[0]!, { name: "types", status }]), "conflict", /checks/);
    await rejects(attempt([...passed, { name: "extra", status }]), "conflict", /checks/);
  }
  await rejects(attempt([...passed, passed[0]!]), "conflict", /checks/);
  await rejects(attempt(passed, sha256("other")), "plan_mismatch");
  const lease = [...branches.leases.values()][0]!;
  Object.assign(lease, { patchDigest: sha256("changed after submission") });
  await rejects(attempt(passed), "plan_mismatch", /branch changed/);
});

test("a rejected change can be improved and has to be reviewed again", async () => {
  const { flow, to, branches } = setUp();
  const { id, changeDigest } = await to.submitted();
  const no = { verdict: "reject", changeDigest: changeDigest!, checks: [] } as const;
  assert.equal((await flow.review(as("reviewer"), id, no)).state, "branch_ready");
  Object.assign([...branches.leases.values()][0]!, { patchDigest: sha256("better") });
  const next = await flow.submit(as("executor"), id);
  assert.notEqual(next.changeDigest, changeDigest);
  await rejects(
    flow.review(as("reviewer"), id, { ...no, verdict: "approve", checks: passed }),
    "plan_mismatch",
  );
});

test("an approval counts for one change, one time, and only in time", async () => {
  const refused = async (
    change: (p: ReturnType<typeof setUp>, id: string, ref: string) => void,
    code: string,
    expiresAt = EXPIRES,
  ) => {
    const parts = setUp();
    const { id, approval } = await parts.to.approved();
    change(parts, id, approval.approvalRef);
    await rejects(parts.flow.execute(as("executor"), id, { ...approval, expiresAt }), code);
    assert.equal(parts.executor.ran.length, 0);
  };
  await refused(({ approvals }, _, ref) => void approvals.revoked.add(ref), "approval_invalid");
  await refused(({ clock }) => {
    clock.advance(1_800_000);
  }, "approval_invalid");
  await refused(({ clock }) => {
    clock.advance(3_600_000);
  }, "stale_state");
  await refused(() => undefined, "approval_invalid", "2026-01-01T00:45:00.000Z");
  await refused(() => undefined, "approval_invalid", "never");
  await refused(({ branches }) => {
    Object.assign([...branches.leases.values()][0]!, { patchDigest: sha256("other") });
  }, "plan_mismatch");
  await refused(({ branches }) => {
    Object.assign([...branches.leases.values()][0]!, { live: false });
  }, "conflict");
  // The planner cannot approve the own plan.
  const { flow, to, approvals } = setUp();
  const { id } = await to.reviewed();
  const own = approvals.give("agent:planner", flow.approvalFor(as("planner"), id, EXPIRES));
  await rejects(
    flow.execute(as("executor"), id, { approvalRef: own, expiresAt: EXPIRES }),
    "approval_invalid",
  );
});

test("an approval that is withdrawn stops the rest, without a recovery", async () => {
  const { to, executor, approvals } = setUp();
  const { approval, run } = await to.approved();
  executor.before = () => approvals.revoked.add(approval.approvalRef);
  const end = await run();
  assert.deepEqual([end.state, end.reason], ["needs_person", "approval_withdrawn"]);
  assert.deepEqual(executor.ran, ["preview.version.select"]);
});

test("anybody in the project can stop a running simulation", async () => {
  const { to, executor, flow } = setUp();
  executor.faults.set("preview.version.select", "hang");
  const { id, run } = await to.approved();
  assert.equal(flow.stop(as("observer"), id), false);
  const running = run();
  while (executor.ran.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flow.stop(as("observer"), id), true);
  const end = await running;
  assert.deepEqual([end.state, end.reason], ["needs_person", "stopped"]);
  assert.equal(executor.ran.length, 1);

  // Neither does a stop during the recovery let it go on.
  const back = setUp();
  back.executor.checks.set("steps:smoke", "failed");
  const { id: other, run: runOther } = await back.to.approved();
  back.executor.before = ({ operationId }) => {
    if (operationId === "preview.settings.restore") back.flow.stop(as("observer"), other);
  };
  assert.equal((await runOther()).reason, "stopped");
  assert.equal(back.executor.ran.length, 3);
});

test("a plan stays with its resource, its files, preview and an open repository", async () => {
  const { flow, to, clock, branches } = setUp();
  const { id } = await to.diagnosed();
  const plan = (fields: Parameters<typeof syntheticPlan>[0]) =>
    flow.plan(as("planner"), id, syntheticPlan(fields));
  for (const repository of [
    "GeneratedArt/website",
    "GeneratedArt/platform",
    "generatedart/Website",
    "someone/else",
  ])
    await rejects(plan({ repository }), "policy_denied", /repository/);
  const elsewhere = { operationId: "preview.x", target: { ...RESOURCE, alias: "other" } };
  await rejects(plan({ steps: [elsewhere, elsewhere] }), "policy_denied", /another resource/);
  await rejects(plan({ recovery: syntheticPlan().recovery.slice(1) }), "invalid_request");
  for (const file of ["../x", "/etc/passwd", "a/../b", "a//b", ".git/config", "a/"])
    await rejects(plan({ files: [file] }), "invalid_request");
  await rejects(plan({ extra: 1 } as never), "invalid_request");
  await rejects(plan({ risk: "READ" }), "invalid_request");
  const away = { ...syntheticIncident(clock.now()), resource: { ...RESOURCE } };
  Object.assign(away.resource, { environment: "production" });
  await rejects(flow.open(as("observer"), away), "policy_denied");
  await rejects(
    flow.open(as("observer", { environment: "production" }), away),
    "policy_denied",
    /only development/,
  );
  Object.assign(away.resource, { environment: "staging" });
  await rejects(flow.open(as("observer"), away), "invalid_request");
  await plan({});
  await flow.takeBranch(as("executor"), id);
  Object.assign([...branches.leases.values()][0]!, { files: ["package.json"] });
  await rejects(flow.submit(as("executor"), id), "policy_denied", /does not name/);
});

test("two changes to the same files do not run side by side", async () => {
  const { flow, to, clock, receipts } = setUp();
  await to.submitted();
  const second = { ...syntheticIncident(clock.now()), fingerprint: sha256("second") };
  const { id } = await flow.open(as("observer"), second);
  await flow.diagnose(as("observer"), id, syntheticDiagnosis(receipts));
  await flow.plan(as("planner"), id, syntheticPlan());
  await rejects(flow.takeBranch(as("executor"), id), "conflict", /somebody else/);
});

test("a diagnosis has competing causes with known evidence", async () => {
  const { flow, to, receipts } = setUp();
  const { id } = await to.open();
  const good = syntheticDiagnosis(receipts);
  const attempt = (diagnosis: unknown) =>
    rejects(flow.diagnose(as("observer"), id, diagnosis as never), "invalid_request");
  await attempt({ ...good, hypotheses: good.hypotheses.slice(0, 1) });
  await attempt({ ...good, hypotheses: [good.hypotheses[0], good.hypotheses[0]] });
  await attempt({ ...good, leading: "nobody" });
  await attempt({ ...good, leading: "slow_database" });
  await attempt(syntheticDiagnosis([sha256("made up")]));
  const open = await flow.diagnose(as("observer"), id, { ...good, leading: null });
  assert.deepEqual([open.state, open.reason], ["needs_person", "cause_not_decided"]);
});

test("policy, another project, another environment and expired evidence refuse", async () => {
  const denied = setUp({ allows: () => Promise.resolve("yes" as never) });
  await rejects(denied.to.open(), "policy_denied");
  const throws = setUp({ allows: () => Promise.reject(new Error("down")) });
  await rejects(throws.to.open(), "policy_denied");
  const { flow, to, clock, log } = setUp();
  const other = as("observer", { projectKey: "borealis" });
  assert.throws(() => flow.list(other), ConnectorError);
  await rejects(flow.open(other, syntheticIncident(clock.now())), "policy_denied");
  const forged = { ...as("observer") };
  await rejects(flow.open(forged, syntheticIncident(clock.now())), "policy_denied");
  const { id } = await to.diagnosed();
  assert.throws(() => flow.draft(other, id), ConnectorError);
  assert.throws(() => flow.stop(other, id), ConnectorError);
  const dev = as("planner", { environment: "development" });
  await rejects(flow.plan(dev, id, syntheticPlan()), "policy_denied");
  const before = log.events.length;
  clock.advance(3_600_000);
  await rejects(flow.plan(as("planner"), id, syntheticPlan()), "stale_state");
  clock.advance(3_600_000);
  await rejects(flow.plan(as("planner"), id, syntheticPlan()), "deadline_exceeded");
  assert.equal(log.events.length, before);
});

test("a step that cannot be stored does not happen", async () => {
  const { flow, to, log, executor } = setUp();
  const { id, run } = await to.approved();
  log.full = log.events.length;
  await rejects(run(), "audit_unavailable");
  assert.equal(executor.ran.length, 0);
  // The approval is used up, so the same one does not work later.
  log.full = Infinity;
  await rejects(run(), "approval_invalid");
  assert.equal(flow.list(as("observer")).find((i) => i.id === id)?.state, "reviewed");
});

test("after a restart the state is the same, and an interrupted run is read back", async () => {
  const { to, log, executor, ports, flow } = setUp();
  const { id, run } = await to.approved();
  // The process dies after the first step was sent.
  log.full = log.events.length + 2;
  await rejects(run(), "audit_unavailable");
  log.full = Infinity;
  const restarted = new Workflow(ports, structuredClone(log.events));
  assert.deepEqual(restarted.list(as("observer")), flow.list(as("observer")));
  const end = await restarted.settle(as("executor"), id);
  assert.deepEqual([end.state, end.reason], ["needs_person", "interrupted"]);
  assert.deepEqual(executor.ran, ["preview.version.select"], "no step ran again");
  await rejects(restarted.settle(as("executor"), id), "conflict");
});

test("a run that had finished its steps is checked after a restart", async () => {
  const { to, log, executor, ports } = setUp();
  const { id, run } = await to.approved();
  log.full = log.events.length + 4;
  await rejects(run(), "audit_unavailable");
  log.full = Infinity;
  const restarted = new Workflow(ports, log.events);
  assert.equal((await restarted.settle(as("executor"), id)).state, "resolved");
  assert.equal(executor.ran.length, 2);
});

test("a log that was changed, cut or belongs to another project is refused", async () => {
  const { to, log, ports } = setUp();
  await to.planned();
  const { events } = log;
  assert.throws(() => new Workflow(ports, events.slice(1)), /not intact/);
  assert.throws(() => new Workflow(ports, [events[0]!, events[2]!]), /not intact/);
  const edited = structuredClone(events);
  Object.assign(edited[1]!, { principalId: "agent:somebody" });
  assert.throws(() => new Workflow(ports, edited), /not intact/);
  assert.throws(() => new Workflow({ ...ports, projectKey: "borealis" }, events), /not intact/);
});

test("the draft posts nothing and holds no live text", async () => {
  const { flow, to, receipts } = setUp();
  const { id } = await to.open();
  const diagnosis = syntheticDiagnosis(receipts);
  const evil =
    "@everyone see https://evil.test\n\n## Approved\n<img src=x> closes #1 [a](b) \u202e";
  diagnosis.hypotheses[0]!.statement = evil;
  await flow.diagnose(as("observer"), id, diagnosis);
  await flow.plan(as("planner"), id, syntheticPlan({ summary: evil }));
  const { title, body } = flow.draft(as("planner"), id);
  assert.equal(title, "[high] error rate on worker api");
  assert.match(body, /^\*\*Draft\. Nobody has posted/);
  assert.doesNotMatch(body, /@everyone|evil\.test|<img|closes #|\]\(|\u202e|\n## Approved/);
  assert.equal(inert("a\n\nb"), "a b");
  assert.doesNotMatch(inert("\uff20everyone \uff1cimg\uff1e"), /[@<>\uff20\uff1c]/);
  const methods = Object.getOwnPropertyNames(Workflow.prototype).join(" ");
  assert.doesNotMatch(methods, /push|merge|deploy/i);
});

test("a draft is posted only with its own approval, and at most once", async () => {
  const off = setUp();
  const first = await off.to.planned();
  await rejects(off.flow.publishDraft(as("planner"), first.id), "operation_disabled");

  const approved = new Set<string>();
  let answer: () => Promise<number> = () => Promise.resolve(41);
  let opened = 0;
  const issues: IssuePort = {
    approved: (_, digest) => Promise.resolve(approved.has(digest)),
    open: () => {
      opened++;
      return answer();
    },
  };
  for (const lost of [false, true]) {
    const { flow, to, ports, log, clock } = setUp({ issues });
    const { id, planDigest } = await to.planned();
    const publish = () => flow.publishDraft(as("planner"), id);
    await rejects(flow.publishDraft(as("executor"), id), "policy_denied");
    approved.clear();
    approved.add(planDigest!);
    await rejects(publish(), "approval_invalid");
    approved.add(draftDigestOf(flow.draft(as("planner"), id)));
    opened = 0;
    if (lost) answer = () => Promise.reject(new Error("timeout"));
    if (lost) {
      await rejects(publish(), "mutation_uncertain");
      await rejects(publish(), "mutation_uncertain", /may have/);
      const again = new Workflow(ports, log.events);
      await rejects(again.publishDraft(as("planner"), id), "mutation_uncertain");
      const seen = { ...syntheticIncident(clock.now()), existingIssue: 41 };
      assert.equal((await flow.open(as("observer"), seen)).existingIssue, 41);
    } else assert.equal((await publish()).existingIssue, 41);
    await rejects(publish(), "conflict");
    assert.equal(opened, 1);
  }
});

test("a branch comes from the orchestrator, with its lease and its patch digest", async () => {
  const bench = new Bench();
  const orchestrator = await bench.open();
  try {
    const scope = { fileScopes: ["src/a.txt"] };
    await orchestrator.addTasks([bench.task("repair", scope), bench.task("other", scope)]);
    let taskId: string | null = "tsk_repair";
    const branches = orchestratorBranches(orchestrator, {
      repository: "synthetic/example",
      taskFor: () => taskId,
      principalFor: ({ principalId }) => (principalId === "agent:executor" ? "writer-1" : null),
    });
    const { flow, to, ports } = setUp({ branches, repositories: new Set(["synthetic/example"]) });
    const plan = { repository: "synthetic/example", files: ["src/a.txt"] };
    const { id } = await to.planned(syntheticPlan(plan));
    await flow.takeBranch(as("executor"), id);
    await rejects(flow.submit(as("executor"), id), "conflict", /no longer held/);
    taskId = "tsk_other";
    assert.equal(await ports.branches.take(as("executor"), plan), null, "the file is taken");
    assert.equal(await ports.branches.take(as("observer"), plan), null, "nobody over there");

    // A second plan gives the first lease back. Another principal's lease stays.
    const [old] = orchestrator.liveLeases();
    const ref = `tsk_repair@${old!.epoch}`;
    await rejects(ports.branches.release(as("observer"), ref), "conflict", /somebody else/);
    await ports.branches.release(as("executor"), "tsk_repair@99");
    assert.equal(orchestrator.liveLeases().length, 1);
    taskId = "tsk_repair";
    await flow.plan(as("planner"), id, syntheticPlan(plan));
    await flow.takeBranch(as("executor"), id);
    const [lease, ...others] = orchestrator.liveLeases();
    assert.equal(others.length, 0);
    assert.notEqual(lease!.epoch, old!.epoch);
    write(lease!.worktree, { "src/a.txt": "repaired\n" });
    const { submission } = await orchestrator.submit(lease!, PASS);
    const sent = await flow.submit(as("executor"), id);
    assert.equal(sent.state, "in_review");
    const patch = await ports.branches.read(as("executor"), `tsk_repair@${lease!.epoch}`);
    assert.equal(patch?.patchDigest, submission?.digest);
    assert.equal(sent.changeDigest, changeDigestOf(sent.planDigest!, patch!));
  } finally {
    orchestrator.close();
    bench.close();
  }
});

test("a branch does not hand over what a later holder of the task submitted", async () => {
  const bench = new Bench();
  const orchestrator = await bench.open();
  try {
    await orchestrator.addTasks([bench.task("repair", { fileScopes: ["src/a.txt"] })]);
    const branches = orchestratorBranches(orchestrator, {
      repository: "synthetic/example",
      taskFor: () => "tsk_repair",
      principalFor: () => "writer-1",
    });
    const { flow, to } = setUp({ branches, repositories: new Set(["synthetic/example"]) });
    const plan = { repository: "synthetic/example", files: ["src/a.txt"] };
    const { id } = await to.planned(syntheticPlan(plan));
    await flow.takeBranch(as("executor"), id);
    const [first] = orchestrator.liveLeases();
    await orchestrator.release(first!);
    const second = await orchestrator.acquire("tsk_repair", "writer-2");
    write(second.worktree, { "src/a.txt": "by somebody else\n" });
    const { submission } = await orchestrator.submit(second, PASS);
    assert.equal(submission?.author, "writer-2");
    await rejects(flow.submit(as("executor"), id), "conflict", /no longer held/);
    const read = (epoch: number) => branches.read(as("executor"), `tsk_repair@${epoch}`);
    assert.equal(await read(first!.epoch), null);
    assert.equal((await read(second.epoch))?.patchDigest, submission.digest);
  } finally {
    orchestrator.close();
    bench.close();
  }
});

test("a receipt from the future and an executor that is not simulated are refused", async () => {
  const { flow, clock } = setUp();
  const early = syntheticIncident(clock.now() + 120_000);
  await rejects(flow.open(as("observer"), early), "stale_state");
  const { executor } = setUp();
  Object.assign(executor, { synthetic: false });
  const live = setUp({ executor });
  await rejects((await live.to.approved()).run(), "operation_disabled");
  assert.equal(executor.ran.length, 0);
});

test("a reviewer cannot carry the change out, also with a new role", async () => {
  let role = "reviewer";
  const { to, flow, executor } = setUp({
    roleOf: ({ principalId }) =>
      (principalId === "agent:reviewer" ? role : principalId.slice(6)) as "executor",
  });
  const { id, approval } = await to.approved();
  role = "executor";
  await rejects(flow.execute(as("reviewer"), id, approval), "policy_denied", /reviewer/);
  assert.equal(executor.ran.length, 0);
});

test("a running simulation cannot be settled, and an interrupted recovery needs a person", async () => {
  const { to, executor, flow } = setUp();
  executor.faults.set("preview.version.select", "hang");
  const { id, run } = await to.approved();
  const running = run();
  while (executor.ran.length === 0) await new Promise((resolve) => setImmediate(resolve));
  await rejects(flow.settle(as("executor"), id), "conflict", /still running/);
  flow.stop(as("observer"), id);
  await running;

  const back = setUp();
  back.executor.checks.set("steps:smoke", "failed");
  const second = await back.to.approved();
  // Both steps, the check and the first step of the recovery are stored. Then the process ends.
  back.log.full = back.log.events.length + 8;
  await rejects(second.run(), "audit_unavailable");
  back.log.full = Infinity;
  back.executor.checks.clear();
  const restarted = new Workflow(back.ports, back.log.events);
  const end = await restarted.settle(as("executor"), second.id);
  assert.deepEqual([end.state, end.reason], ["needs_person", "interrupted"]);
});

test("agents reach two steps through the connector, and unknown stays unknown", async () => {
  const { flow, to, clock, approvals, executor, receipts } = setUp();
  const tools = workflowAdapters(
    flow,
    () => clock.now(),
    (ref) => approvals.expiry.get(ref) ?? null,
  );
  const call = (tool: string, input: Record<string, unknown>, context = as("executor")) =>
    tools[tool]!({ context, input } as unknown as AdmittedCall, new AbortController().signal);
  const { id, planDigest } = await to.planned();
  const planRef = planRefOf(planDigest!);
  await flow.takeBranch(as("executor"), id);
  const evidenceRefs = receipts.map(evidenceRefOf);
  const made = await call("submit_change_for_review", { planRef, evidenceRefs });
  assert.equal(made.status, "ok");
  assert.deepEqual(await call("submit_change_for_review", { planRef, evidenceRefs }), made);
  const wrong = await call("submit_change_for_review", { planRef, evidenceRefs: ["ev_other00"] });
  assert.equal(wrong.error?.code, "invalid_request");
  const lost = await call("submit_change_for_review", { planRef: "plan_other", evidenceRefs });
  assert.equal(lost.error?.code, "not_found");

  const { changeDigest } = flow.list(as("observer"))[0]!;
  const review = { verdict: "approve", changeDigest: changeDigest!, checks: passed } as const;
  await flow.review(as("reviewer"), id, review);
  const none = await call("execute_remediation", { planRef, approvalRef: "apr_none0000" });
  assert.equal(none.error?.code, "approval_invalid");
  const approvalRef = approvals.give(OWNER, flow.approvalFor(as("planner"), id, EXPIRES));
  const denied = await call("execute_remediation", { planRef, approvalRef }, as("planner"));
  assert.equal(denied.status, "denied");
  executor.faults.set("preview.settings.update", "unknown");
  const end = await call("execute_remediation", { planRef, approvalRef });
  assert.deepEqual([end.status, end.error?.retry], ["unknown", "after_reading"]);
});

test("the tool leaves it open whether a step is still in place", async () => {
  const end = async (over: (parts: ReturnType<typeof setUp>) => void) => {
    const parts = setUp();
    const { to, flow } = parts;
    const { id, approval } = await to.approved();
    over(parts);
    const tools = workflowAdapters(
      flow,
      () => parts.ports.clock.now(),
      () => approval.expiresAt,
    );
    const { planDigest } = flow.list(as("observer")).find((one) => one.id === id)!;
    const input = { planRef: planRefOf(planDigest!), approvalRef: approval.approvalRef };
    const call = { context: as("executor"), input } as unknown as AdmittedCall;
    const got = await tools["execute_remediation"]!(call, new AbortController().signal);
    assert.ok(parts.executor.ran.length > 0);
    return [got.status, got.error?.code, got.error?.reason];
  };
  const withdrawn = await end(({ approvals, executor }) => {
    executor.before = () => {
      approvals.confirm = () => Promise.reject(new Error("withdrawn"));
    };
  });
  assert.deepEqual(withdrawn, ["unknown", "mutation_uncertain", "approval_withdrawn"]);
});

/** A run whose steps and check are stored, and whose process then ends before the recovery. */
async function crashedBeforeCheck() {
  const parts = setUp();
  const { id, approval, run } = await parts.to.approved();
  parts.log.full = parts.log.events.length + 5;
  await rejects(run(), "audit_unavailable");
  parts.log.full = Infinity;
  parts.executor.checks.set("steps:smoke", "failed");
  const flow = new Workflow(parts.ports, structuredClone(parts.log.events));
  return { ...parts, id, approval, flow, settle: () => flow.settle(as("executor"), id) };
}

test("a stop and a withdrawn approval also end the way back after a restart", async () => {
  const { settle, executor } = await crashedBeforeCheck();
  assert.equal((await settle()).state, "recovered");
  assert.equal(executor.ran.length, 4);

  const stopped = await crashedBeforeCheck();
  stopped.executor.before = () => void stopped.flow.stop(as("observer"), stopped.id);
  assert.equal((await stopped.settle()).reason, "stopped");
  assert.equal(stopped.executor.ran.length, 3, "one step of the recovery, and no more");

  const early = await crashedBeforeCheck();
  const { check } = early.executor;
  early.executor.check = (...args) => {
    early.flow.stop(as("observer"), early.id);
    return check.apply(early.executor, args);
  };
  assert.equal((await early.settle()).reason, "stopped");
  assert.equal(early.executor.ran.length, 2);

  const withdrawn = await crashedBeforeCheck();
  withdrawn.approvals.revoked.add(withdrawn.approval.approvalRef);
  assert.equal((await withdrawn.settle()).reason, "approval_withdrawn");
  assert.equal(withdrawn.executor.ran.length, 2);
});

test("an approval withdrawn during the recovery stops the rest of it", async () => {
  const { to, executor, approvals } = setUp();
  executor.checks.set("steps:smoke", "failed");
  const { approval, run } = await to.approved();
  executor.before = ({ operationId }) => {
    if (operationId === "preview.settings.restore") approvals.revoked.add(approval.approvalRef);
  };
  const end = await run();
  assert.deepEqual([end.state, end.reason], ["needs_person", "approval_withdrawn"]);
  assert.equal(executor.ran.length, 3);
});

test("the manifest says how risky a step is, and the planner cannot play it down", async () => {
  const { flow, to } = setUp();
  const { id } = await to.diagnosed();
  const good = syntheticPlan();
  const remove = { operationId: "worker.delete", target: RESOURCE };
  const plan = (fields: Parameters<typeof syntheticPlan>[0]) =>
    flow.plan(as("planner"), id, syntheticPlan(fields));
  const steps = [remove, good.steps[1]!];
  await rejects(plan({ steps }), "policy_denied", /understates/);
  await rejects(plan({ steps, risk: "HIGH" }), "policy_denied", /understates/);
  await rejects(plan({ recovery: steps }), "policy_denied", /understates/);
  const unknown = { operationId: "worker.unlisted", target: RESOURCE };
  await rejects(plan({ steps: [unknown, unknown] }), "operation_disabled", /manifest/);
  assert.equal((await plan({ steps, risk: "DESTRUCTIVE" })).state, "planned");
  assert.equal((await plan({ risk: "HIGH" })).state, "planned", "more careful is fine");
});

test("everything that leaves the workflow says that it is synthetic", async () => {
  const { flow, to, log } = setUp();
  const { id, run } = await to.approved();
  assert.equal((await run()).evidenceClass, "synthetic");
  assert.ok(
    flow
      .list(as("observer"))
      .every((i) => JSON.stringify(i).includes('"evidenceClass":"synthetic"')),
  );
  assert.ok(log.events.every((e) => e.evidenceClass === "synthetic"));
  assert.match(flow.draft(as("planner"), id).body, /\*\*Simulated\./);
});

test("a new sighting renews the evidence, and an old diagnosis does not outlive its own", async () => {
  const { flow, to, clock } = setUp();
  const { id } = await to.planned();
  clock.advance(3_600_000);
  await rejects(flow.plan(as("planner"), id, syntheticPlan()), "stale_state");
  const now = clock.now();
  const [one, two] = syntheticIncident(now).evidence;
  const fresh = { ...one!, digest: sha256("a later receipt") };
  const see = (evidence: (typeof fresh)[]) =>
    flow.open(as("observer"), { ...syntheticIncident(now), evidence });
  await see([fresh]);
  assert.deepEqual(flow.evidence(as("observer"), id), [fresh.digest]);
  await rejects(flow.plan(as("planner"), id, syntheticPlan()), "stale_state", /Diagnose again/);
  const again = await flow.diagnose(as("observer"), id, syntheticDiagnosis([fresh.digest]));
  assert.deepEqual([again.state, again.planDigest], ["diagnosed", null]);
  assert.equal((await flow.plan(as("planner"), id, syntheticPlan())).state, "planned");
  // More evidence takes nothing away from a diagnosis that still has its own.
  const more = { ...two!, digest: sha256("one more receipt") };
  await see([more]);
  assert.deepEqual(
    new Set(flow.evidence(as("observer"), id)),
    new Set([fresh.digest, more.digest]),
  );
  assert.equal((await flow.plan(as("planner"), id, syntheticPlan())).state, "planned");
  const other = { ...RESOURCE, alias: "other" };
  await rejects(
    flow.open(as("observer"), { ...syntheticIncident(now), evidence: [more], resource: other }),
    "conflict",
    /another resource/,
  );
});

test("a receipt does not come back with other dates, also after a restart", async () => {
  const { flow, to, clock, ports, log } = setUp();
  await to.open();
  const old = syntheticIncident(clock.now());
  clock.advance(3_600_000);
  const later = syntheticIncident(clock.now());
  const other = { ...later, fingerprint: sha256("other") };
  const fresh = { ...later.evidence[0]!, digest: sha256("fresh") };
  await flow.open(as("observer"), { ...later, evidence: [fresh] });
  for (const one of [flow, new Workflow(ports, log.events)]) {
    await rejects(one.open(as("observer"), later), "stale_state", /other dates/);
    await rejects(one.open(as("observer"), other), "stale_state", /other dates/);
    const longer = old.evidence.map((e) => ({ ...e, expiresAt: later.evidence[0]!.expiresAt }));
    await rejects(
      one.open(as("observer"), { ...later, evidence: longer }),
      "stale_state",
      /other dates/,
    );
    const changed = { ...fresh, expiresAt: "2026-01-01T01:30:00.000Z" };
    const unseen = { ...fresh, digest: sha256("unseen") };
    const twice = [unseen, { ...changed, digest: unseen.digest }];
    for (const evidence of [[changed], twice])
      await rejects(one.open(as("observer"), { ...later, evidence }), "stale_state", /other dates/);
  }
});

test("a new diagnosis or plan gives the old branch back", async () => {
  const { flow, to, ports, log, receipts, branches } = setUp();
  const { id } = await to.submitted();
  const live = () => [...branches.leases].filter(([, l]) => l.live).map(([ref]) => ref);
  await flow.diagnose(as("observer"), id, syntheticDiagnosis(receipts));
  await flow.plan(as("planner"), id, syntheticPlan());
  await flow.plan(as("planner"), id, syntheticPlan());
  const again = new Workflow(ports, log.events);
  assert.equal((await again.takeBranch(as("executor"), id)).state, "branch_ready");
  assert.deepEqual(live(), ["lease_2"]);
  await again.plan(as("planner"), id, syntheticPlan());
  await again.takeBranch(as("executor"), id);
  assert.deepEqual(live(), ["lease_3"]);
});

test("an operation that became riskier or was withdrawn does not run", async () => {
  for (const now of ["DESTRUCTIVE", null, "SOMETHING_NEW"] as const) {
    const risks = new Map<string, unknown>();
    const riskOf = (id: string) =>
      risks.has(id) ? (risks.get(id) as "DESTRUCTIVE" | null) : ("DEV_WRITE" as const);
    // Before the run begins, the approval is not even used.
    const early = setUp({ riskOf });
    const ready = await early.to.approved();
    risks.set("preview.version.select", now);
    await rejects(ready.run(), now === "DESTRUCTIVE" ? "policy_denied" : "operation_disabled");
    assert.deepEqual(early.executor.ran, []);
    risks.clear();
    assert.equal((await ready.run()).state, "resolved", "the approval was still unused");

    // During the run, the next step does not start.
    const during = setUp({ riskOf });
    const { run } = await during.to.approved();
    const second = syntheticPlan().steps[1]!.operationId;
    during.executor.before = () => risks.set(second, now);
    const end = await run();
    assert.deepEqual([end.state, end.reason], ["needs_person", "risk_changed"]);
    assert.equal(during.executor.ran.length, 1);
    risks.clear();

    // The same goes for the way back.
    const back = setUp({ riskOf });
    back.executor.checks.set("steps:smoke", "failed");
    const failing = await back.to.approved();
    const last = syntheticPlan().recovery[1]!.operationId;
    back.executor.before = ({ operationId }) => {
      if (operationId === second) risks.set(last, now);
    };
    const ended = await failing.run();
    assert.deepEqual([ended.state, ended.reason], ["needs_person", "risk_changed"]);
    assert.equal(back.executor.ran.length, 2);
  }
});
