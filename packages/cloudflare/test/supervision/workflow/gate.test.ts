import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  type ChangeKind,
  ChangePlanner,
  type JsonObject,
  type Observer,
  PLAN_OPERATION,
  PlanJournal,
  type StepDraft,
} from "../../../src/change/planner/index.ts";
import { type ApprovalBinding, ConnectorError } from "../../../src/core/contracts/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { CloudflareTransport } from "../../../src/core/transport/index.ts";
import { createIdentity } from "../../../src/identity/policy/index.ts";
import { plannedChanges, type Role, Workflow } from "../../../src/supervision/workflow/index.ts";
import {
  syntheticDiagnosis,
  syntheticIncident,
  syntheticPlan,
  syntheticPorts,
} from "../../../src/supervision/workflow/synthetic.ts";
import {
  answer,
  at,
  grant,
  keys,
  maps,
  Recorder,
  ref,
  verified,
  World,
} from "../../identity/grants/world.ts";

// Approvals, signing, log, transport, planner and executor are the real ones, and each role is
// another principal. Only the provider, the vault and the signing keys are fixtures.

const TEAM: Readonly<Record<string, Role>> = {
  ...{ "agent-observer": "observer", "agent-planner": "planner" },
  ...{ "model-a": "executor", "agent-reviewer": "reviewer" },
};
const target = ref();
const settings: Observer = async (reader, one) => {
  const { usage_model: mode = null } = (await reader.read(
    "workers.settings.get",
    one,
  )) as JsonObject;
  return { state: { mode } };
};
const call = (mode: string) => ({
  ...{ operationId: "workers.settings.update", target, params: {}, files: [] as const },
  ...{ body: { settings: { usage_model: mode } }, observer: "settings" },
  ...{ expected: { mode }, summary: `mode ${mode}` },
});
const step: StepDraft = {
  ...call("standard"),
  ...{ id: "mode", recoverability: "reversible", recovery: { ...call("bundled"), notes: [] } },
};
const kind: ChangeKind = {
  ...{ kind: "worker.mode", targetKind: "worker", observers: { settings }, baseline: "settings" },
  spec: { type: "object", additionalProperties: false, required: [], properties: {} },
  plan: () =>
    Promise.resolve({
      ...{ steps: [step], recoveryLimits: [] },
      impact: { affects: [], notes: [], quota: null, cost: null },
    }),
};

class Connected extends World {
  override readonly identity: World["identity"];
  readonly planner: ChangePlanner;
  readonly flow: Workflow;
  readonly parts: ReturnType<typeof syntheticPorts>;
  mode = "bundled";
  requests = 0;

  constructor() {
    const http = new Recorder();
    super({ http });
    const { clock } = this;
    this.identity = createIdentity({
      ...{ path: ":memory:", http, clock, manifest: MANIFEST },
      keys: [keys.issuer.trusted, keys.operator.trusted, keys.owner.trusted],
      localOperations: [PLAN_OPERATION],
      vault: { read: (name, generation) => this.vaultRead(`${name}/${generation}`) },
      planIsCurrent: (context, digest) => this.planner.planIsCurrent(context, digest),
    });
    const { grants, policy, broker, log } = this.identity;
    const client = new CloudflareTransport({
      ...{ manifest: MANIFEST, http, clock, random: () => 1 },
      ...{ directory: grants, authorizer: policy, broker, audit: log },
    });
    const journal = new PlanJournal(":memory:");
    this.planner = new ChangePlanner({
      ...{ kinds: [kind], client, directory: grants, authorizer: policy, manifest: MANIFEST },
      ...{ journal, clock },
    });
    const changes = plannedChanges({
      ...{ planner: this.planner, mutations: client, approvals: policy, directory: grants },
      ...{ manifestDigest: MANIFEST.digest, journal, audit: log, clock },
      artifacts: { get: () => assert.fail("no artifact") },
    });
    this.parts = syntheticPorts(clock);
    this.flow = new Workflow({
      ...{ ...this.parts.ports, projectKey: "alpha", approvals: policy, changes },
      roleOf: ({ principalId }) => TEAM[principalId] ?? null,
      riskOf: (id) =>
        MANIFEST.list().find(({ descriptor }) => descriptor.id === id)?.descriptor.risk ?? null,
    });
    http.respond = (request) => {
      if (request.url.endsWith("/tokens/verify")) return Promise.resolve(verified());
      if (request.method === "PATCH") {
        // A form with one part that holds the settings.
        const sent = Buffer.from(request.body ?? "").toString();
        this.mode = /"usage_model":"(\w+)"/.exec(sent)?.[1] ?? assert.fail("no mode");
      }
      const result = { usage_model: this.mode };
      return Promise.resolve(answer({ success: true, errors: [], result }));
    };
  }

  as(principalId: string) {
    const requestId = `request-${(this.requests += 1)}`;
    return this.context({ principalId, requestId, deadline: at(600) });
  }
  get writes(): number {
    return this.http.requests.filter(({ method }) => method === "PATCH").length;
  }
  /** What the operator does with a tool of their own. */
  sign(binding: ApprovalBinding): { approvalRef: string; expiresAt: string } {
    const approvalRef = this.identity.approvals.add(
      keys.operator.seal("change-approval", {
        ...{ schema: "change-approval/1", binding },
        approvalRef: `apr_${randomBytes(16).toString("hex")}`,
        approvedAt: new Date(this.clock.now()).toISOString(),
      }),
    );
    return { approvalRef, expiresAt: binding.expiresAt };
  }
}

async function start() {
  const w = new Connected();
  w.identity.grants.loadMap(keys.issuer.seal("resource-map", maps.alpha));
  const allowedOperationIds = [
    ...["change.plan", "workers.scripts.list", "workers.settings.get", "workers.settings.update"],
  ];
  w.load(
    grant({ allowedOperationIds }),
    // It has everything that the executor has, and still cannot use the executor's approval.
    grant({ allowedOperationIds, principalId: "agent-planner" }),
    grant({ allowedOperationIds, principalId: "ops-a", role: "operator" }),
  );
  await w.credential("alpha-read", "read", { permissions: ["Workers Scripts Read"] });
  await w.credential("alpha-dev", "dev-write", { permissions: ["Workers Scripts Write"] });
  w.http.requests.length = 0;

  const { flow, planner, clock } = w;
  const cloudPlan = async (who = "model-a") => {
    const { baselineRef } = await clock.drive(planner.baseline(w.as(who), kind.kind, target));
    const intent = {
      changeKind: kind.kind,
      target,
      desiredSpec: {},
      baselineRef,
      findingRef: null,
    };
    return (await clock.drive(planner.plan(w.as(who), intent))).ref;
  };
  const incident = syntheticIncident(clock.now(), { resource: target });
  const { id } = await flow.open(w.as("agent-observer"), incident);
  const receipts = incident.evidence.map((e) => e.digest);
  await flow.diagnose(w.as("agent-observer"), id, syntheticDiagnosis(receipts));
  const input = (ref: string) => syntheticPlan({ cloudPlan: ref, steps: [], recovery: [] });
  const reviewed = async () => {
    await flow.plan(w.as("agent-planner"), id, input(await cloudPlan()));
    await flow.takeBranch(w.as("model-a"), id);
    const { changeDigest } = await flow.submit(w.as("model-a"), id);
    const checks = ["unit", "types"].map((name) => ({ name, status: "passed" as const }));
    const review = { verdict: "approve" as const, changeDigest: changeDigest!, checks };
    await flow.review(w.as("agent-reviewer"), id, review);
  };
  const approve = () => w.sign(flow.approvalFor(w.as("agent-planner"), id, ""));
  const run = (approval: ReturnType<typeof approve>, who = "model-a") =>
    clock.drive(flow.execute(w.as(who), id, approval));
  return { w, id, flow, cloudPlan, input, reviewed, approve, run };
}
const code = (expected: string) => (error: unknown) =>
  error instanceof ConnectorError && error.code === expected;

test("a reviewed plan and its way back pass the real approval gate", async () => {
  const { w, id, flow, reviewed, approve, run } = await start();
  w.parts.executor.checks.set("steps:smoke", "failed");
  await reviewed();
  const first = approve();
  const failed = await run(first);
  assert.deepEqual([failed.state, failed.reason], ["recovery_needed", "check_failed"]);
  assert.deepEqual([w.mode, w.writes], ["standard", 1]);

  await w.clock.drive(flow.planRecovery(w.as("model-a"), id));
  await assert.rejects(run(first), code("approval_invalid"));
  assert.equal(w.writes, 1);
  assert.equal((await run(approve())).state, "recovered");
  assert.deepEqual([w.mode, w.writes], ["bundled", 2]);
  const { log } = w.identity;
  assert.deepEqual([log.open("alpha"), log.verify("alpha").problems], [[], []]);
});

test("without the right approval, nothing leaves", async () => {
  const { w, id, flow, cloudPlan, input, reviewed, approve, run } = await start();
  // One that the planner asked for would never pass the gate, so it is refused at once.
  const own = await cloudPlan("agent-planner");
  await assert.rejects(flow.plan(w.as("agent-planner"), id, input(own)), code("policy_denied"));
  await reviewed();
  const good = approve();
  const none = { ...good, approvalRef: `apr_${"0".repeat(32)}` };
  await assert.rejects(run(none), code("approval_invalid"));
  await assert.rejects(run(good, "agent-planner"), code("policy_denied"));
  w.identity.approvals.revoke(good.approvalRef);
  await assert.rejects(run(good), code("approval_invalid"));
  assert.equal(w.writes, 0);
  assert.equal(flow.list(w.as("model-a"))[0]?.state, "reviewed");
  assert.equal((await run(approve())).state, "resolved");
  assert.equal(w.writes, 1);
});
