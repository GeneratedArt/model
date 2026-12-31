import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  ConnectorError,
  requestDigest,
  refKey,
  type ErrorCode,
  type ResourceRef,
} from "@generatedart/cloudflare";
import {
  CREDENTIAL_CANARY,
  FixtureBroker,
  fixtureRef,
} from "@generatedart/cloudflare/core/fixtures";
import {
  apply,
  approvalUse,
  ChangePlanner,
  PlanExecutor,
  covers,
  differences,
  planDigest,
  PlanJournal,
  type ChangeKind,
  type JsonObject,
  type Observation,
  type Observer,
  type Reader,
  type StepDraft,
} from "@generatedart/cloudflare/change/planner";
import { MANIFEST, OperationManifest } from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport } from "@generatedart/cloudflare/core/transport";
import { FixtureCloud, Refusal, setup, type Fault } from "../support/cloud.ts";
import { matchBaseline } from "../../core/fixtures/baseline.ts";
import { tally } from "../support/baseline.ts";

// Two invented change kinds. `queue.pair` changes two queues, one step each.

const queueRef = fixtureRef({ kind: "queue", alias: "render" });
const deadRef = fixtureRef({ kind: "queue", alias: "render-dead" });
const PROVIDER_ID = "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f";

const settings: Observer = async (reader, target) => {
  const queue = (await reader.read("queues.get", target)) as { settings: JsonObject };
  const { delivery_delay: delay = null, message_retention_period: retention = null } =
    queue.settings;
  return { state: { delay, retention }, outputs: { seen: "value-1" } };
};

const step = (target: ResourceRef, delay: number, before: number): StepDraft => {
  const call = (value: number) => ({
    ...{ operationId: "queues.update", target, params: {}, files: [] as const },
    body: { settings: { delivery_delay: value } },
    ...{ observer: "settings", expected: { delay: value }, summary: `delay ${value}` },
  });
  return {
    ...{ ...call(delay), id: target.alias.replace("-", "_") },
    ...{ recoverability: "reversible", recovery: call(before) },
  };
};

const spec = {
  type: "object",
  additionalProperties: false,
  required: ["delay"],
  properties: { delay: { type: "integer", minimum: 0, maximum: 43_200 } },
};
const base = {
  ...{ targetKind: "queue" as const, spec, observers: { settings }, baseline: "settings" },
};
const impact = { affects: [], notes: [], quota: null, cost: null };

const delayOf = async (reader: Reader, target: ResourceRef) =>
  (await reader.observe("settings", target))?.["delay"] as number;

const pair: ChangeKind = {
  ...{ ...base, kind: "queue.pair" },
  plan: async ({ target, spec: { delay }, reader }) => ({
    steps: [
      step(target, delay as number, await delayOf(reader, target)),
      step(deadRef, (delay as number) + 1, await delayOf(reader, deadRef)),
    ],
    ...{ impact, recoveryLimits: [] },
  }),
};
const one: ChangeKind = {
  ...{ ...base, kind: "queue.one" },
  plan: async ({ target, spec: { delay }, reader }) => ({
    steps: [step(target, delay as number, await delayOf(reader, target))],
    ...{ impact, recoveryLimits: [] },
  }),
};

function world(options: Parameters<typeof setup>[2] = {}, kinds: ChangeKind[] = []) {
  const delays = new Map([
    ["queue-1", 0],
    ["queue-2", 0],
  ]);
  const state = (id = "") => {
    const delay = delays.get(id);
    if (delay === undefined) throw new Refusal(404);
    return { queue_id: id, settings: { delivery_delay: delay, message_retention_period: 60 } };
  };
  const cloud = new FixtureCloud({
    "GET /accounts/*/queues": () => [...delays.keys()].map(state),
    "GET /accounts/*/queues/*": ({ match }) => state(match[1]),
    "PATCH /accounts/*/queues/*": ({ match, body }) => {
      state(match[1]);
      const next = body as { settings: { delivery_delay: number } };
      delays.set(match[1] ?? "", next.settings.delivery_delay);
      return state(match[1]);
    },
  });
  const w = setup([pair, one, ...kinds], cloud, options);
  w.directory
    .add("atlas", queueRef, "queue_id", "queue-1")
    .add("atlas", deadRef, "queue_id", "queue-2");
  return { ...w, delays, now: () => [...delays.values()] };
}

const code = (expected: ErrorCode) => (error: unknown) =>
  error instanceof ConnectorError && error.code === expected;
const states = (receipt: { steps: readonly { state: string }[] }) =>
  receipt.steps.map(({ state }) => state);

void test("a plan is shown, approved, carried out and undone", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  assert.equal(stored.status, "validated");
  assert.deepEqual(w.cloud.changes, []);
  const [first] = stored.plan.steps;
  assert.deepEqual(first?.differences, [{ path: "/delay", before: 0, after: 5 }]);
  assert.equal(stored.plan.risk, "DEV_WRITE");
  assert.equal(stored.plan.evidenceClass, "synthetic");

  const receipt = await w.run(stored);
  assert.equal(receipt.status, "succeeded");
  for (const field of [
    ...(["projectKey", "environment", "policyRevision", "grantRevision"] as const),
    ...(["manifestDigest", "evidenceClass"] as const),
  ]) {
    assert.equal(receipt[field], stored.plan[field], field);
  }
  assert.deepEqual(states(receipt), ["verified", "verified"]);
  assert.deepEqual(w.now(), [5, 6]);
  assert.equal(w.cloud.commits.length, 2);
  assert.equal(w.audit.events.filter(({ kind }) => kind === "reconciliation").length, 2);

  const recovery = await w.recover(stored.ref);
  assert.deepEqual(
    recovery.plan.steps.map(({ id }) => id),
    ["undo_render_dead", "undo_render"],
  );
  assert.notEqual(recovery.plan.digest, stored.plan.digest);
  assert.equal((await w.run(recovery)).status, "succeeded");
  assert.deepEqual(w.now(), [0, 0]);
  assert.equal(w.executor.receipt(w.context(), stored.ref).status, "failed");
  assert.match(w.executor.receipt(w.context(), stored.ref).reason ?? "", /^undone by pln_/);
});

void test("the digest names exactly one plan", async () => {
  const w = world();
  const { plan } = await w.plan("queue.pair", queueRef, { delay: 5 });
  const { digest, ...content } = plan;
  const reversed = Object.fromEntries(Object.entries(content).reverse()) as typeof content;
  assert.equal(planDigest(reversed), digest);
  assert.notEqual(planDigest({ ...content, requestedBy: "agent:other" }), digest);
  const again = await w.plan("queue.pair", queueRef, { delay: 5 });
  assert.notEqual(again.plan.digest, digest);
  assert.notEqual((await w.plan("queue.pair", queueRef, { delay: 6 })).plan.digest, digest);
});

void test("a plan and a receipt hold no provider value and no credential", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const text = JSON.stringify([stored.plan, await w.run(stored)]);
  for (const secret of ["queue-1", "0123456789abcdef0123456789abcdef", "value-1"]) {
    assert.ok(!text.includes(secret));
  }
  assert.ok(!text.includes(CREDENTIAL_CANARY) && !text.includes("canary-message"));
});

void test("a bad intent makes no plan", async () => {
  const w = world();
  const { baselineRef } = await w.clock.drive(
    w.planner.baseline(w.context(), "queue.pair", queueRef),
  );
  const good = {
    ...{ changeKind: "queue.pair", target: queueRef, desiredSpec: { delay: 5 } },
    ...{ baselineRef, findingRef: null },
  };
  const cases: [ErrorCode, object][] = [
    ["invalid_request", { changeKind: "queue.other" }],
    ["invalid_request", { desiredSpec: { delay: 5, token: "x" } }],
    ["invalid_request", { desiredSpec: {} }],
    ["invalid_request", { extra: true }],
    ["invalid_request", { target: fixtureRef() }],
    ["policy_denied", { target: { ...queueRef, environment: "production" } }],
    ["policy_denied", { target: { ...queueRef, alias: "unknown" } }],
    ["stale_state", { baselineRef: null }],
    ["stale_state", { baselineRef: `sha256:${"0".repeat(64)}` }],
  ];
  for (const [expected, change] of cases) {
    const intent = { ...good, ...change };
    await assert.rejects(w.clock.drive(w.planner.plan(w.context(), intent)), code(expected));
  }
  w.authorizer.rule = ({ descriptor }) => descriptor.id !== "change.plan";
  const sent = w.cloud.requests.length;
  await assert.rejects(w.clock.drive(w.planner.plan(w.context(), good)), code("policy_denied"));
  await assert.rejects(
    w.clock.drive(w.planner.baseline(w.context(), "queue.pair", queueRef)),
    code("policy_denied"),
  );
  assert.equal(w.cloud.requests.length, sent);
  assert.deepEqual(w.cloud.changes, []);
});

void test("a change kind cannot propose a careless step", async () => {
  const good = step(queueRef, 5, 0);
  const recovery = good.recovery ?? assert.fail();
  const bad: Record<string, StepDraft[]> = {
    "no recovery": [{ ...good, recovery: null }],
    "a recovery for nothing": [{ ...good, recoverability: "irreversible" }],
    "a recovery to elsewhere": [step(queueRef, 5, 1)],
    "a recovery of another thing": [{ ...good, recovery: { ...recovery, target: deadRef } }],
    "a recovery that only reads": [
      { ...good, recovery: { ...recovery, operationId: "queues.get" } },
    ],
    "a read": [{ ...good, operationId: "queues.get" }],
    "an unknown operation": [{ ...good, operationId: "queues.explode" }],
    "a disabled operation": [{ ...good, operationId: "r2.lifecycle.update" }],
    "a secret": [{ ...good, operationId: "workers.secrets.put", target: fixtureRef() }],
    "another kind of target": [{ ...good, target: fixtureRef() }],
    "a field the operation does not have": [{ ...good, body: { name: "x" } }],
    "a malformed placeholder": [{ ...good, body: { settings: { $env: "HOME" } } }],
    "something of another environment": [
      {
        ...good,
        body: {
          settings: { $id: "queue_id", of: { ...queueRef, environment: "production" as const } },
        },
      },
    ],
    "no effect": [{ ...good, expected: { delay: 0 } }],
    "the same name twice": [good, step(queueRef, 6, 5)],
    nothing: [],
    "a provider ID": [{ ...good, summary: PROVIDER_ID }],
    "a provider ID in a name": [{ ...good, summary: `zone_${PROVIDER_ID}_old` }],
    "a UUID in a name": [{ ...good, summary: "v_00000000-0000-4000-8000-000000000001" }],
    "an unknown observer": [{ ...good, observer: "other", recovery: null }],
    "too many steps": Array.from({ length: 21 }, (_, i) => ({ ...good, id: `s${i}` })),
  };
  for (const [name, steps] of Object.entries(bad)) {
    const kind: ChangeKind = {
      ...{ ...base, kind: "queue.bad" },
      plan: () => Promise.resolve({ steps, impact, recoveryLimits: [] }),
    };
    const w = world({}, [kind]);
    await assert.rejects(w.plan("queue.bad", queueRef, { delay: 5 }), ConnectorError, name);
    if (name === "another kind of target") {
      await assert.rejects(w.plan("queue.bad", queueRef, { delay: 5 }), /has the wrong kind/);
    }
    assert.deepEqual(w.cloud.changes, [], name);
  }
});

void test("an approver can ask whether a plan is still current", async () => {
  const w = world();
  const { ref, plan } = await w.plan("queue.pair", queueRef, { delay: 5 });
  const ask = (digest = plan.digest, fields = {}) =>
    w.clock.drive(w.planner.planIsCurrent(w.context(fields), digest));
  assert.equal(await ask(), true);
  assert.equal(await ask(planDigest({ ...plan, requestedBy: "agent:other" })), false);
  assert.equal(await ask(plan.digest, { projectKey: "borealis" }), false);
  assert.equal(await ask(plan.digest, { environment: "production" }), false);
  // Same start, so the same name, but another digest.
  assert.equal(await ask(`${plan.digest.slice(0, 40)}${"0".repeat(31)}`), false);

  w.delays.set("queue-2", 1);
  assert.equal(await ask(), false);
  w.delays.set("queue-2", 0);
  w.authorizer.policyRevision = "policy-2";
  assert.equal(await ask(), false);
  w.authorizer.policyRevision = "policy-1";
  // No clear answer is not a yes.
  w.delays.delete("queue-2");
  await assert.rejects(ask(), ConnectorError);
  w.delays.set("queue-2", 0);
  w.authorizer.rule = () => false;
  await assert.rejects(ask(), code("policy_denied"));
  w.authorizer.rule = () => true;
  assert.equal(await ask(), true);
  assert.deepEqual(w.cloud.changes, []);
  // The operations changed since.
  const entries = MANIFEST.list().filter(({ descriptor }) => descriptor.id !== "zones.list");
  const { directory, client, journal, clock } = w;
  const updated = new ChangePlanner({
    ...{ kinds: [pair], directory, client, journal, clock, authorizer: w.authorizer },
    manifest: new OperationManifest(entries),
  });
  assert.equal(await clock.drive(updated.planIsCurrent(w.context(), plan.digest)), false);

  const other = await w.plan("queue.one", queueRef, { delay: 7 });
  assert.equal((await w.run(other)).status, "succeeded");
  w.delays.set("queue-1", 0);
  assert.equal(await ask(other.plan.digest), false, "it was carried out");
  assert.equal(await ask(), true);
  w.clock.advance(3_600_000);
  const sent = w.cloud.requests.length;
  assert.equal(await ask(), false, "it expired");
  assert.equal(w.cloud.requests.length, sent);
  assert.ok(ref.startsWith("pln_"));
});

void test("an approval names each request by its digest", async () => {
  const w = world();
  const { plan } = await w.plan("queue.pair", queueRef, { delay: 5 });
  const [first, second] = approvalUse(plan, "apr_x").binding.steps;
  assert.ok(first && second && first.requestDigest !== second.requestDigest);
  const [planned] = plan.steps;
  assert.ok(planned);
  assert.equal(first.requestDigest, requestDigest(planned));
  const body = { settings: { delivery_delay: 6 } };
  assert.notEqual(first.requestDigest, requestDigest({ ...planned, body }));
});

void test("production makes ordinary work high risk", async () => {
  const w = world({ environment: "production" });
  const production = { ...queueRef, environment: "production" } as const;
  w.directory.add("atlas", production, "queue_id", "queue-1");
  const stored = await w.plan("queue.one", production, { delay: 5 });
  assert.equal(stored.plan.risk, "HIGH");
  assert.equal(approvalUse(stored.plan, "apr_x").binding.risk, "HIGH");
});

void test("nothing is changed without a matching approval and the planned state", async () => {
  type W = ReturnType<typeof world>;
  const cases: [string, ErrorCode, (w: W) => unknown][] = [
    ["no approval", "approval_invalid", () => "apr_other"],
    [
      "revoked",
      "approval_invalid",
      (w) => {
        w.approvals.onAsk = () => w.approvals.revoked.add("apr_test");
      },
    ],
    ["another policy", "approval_invalid", (w) => (w.approvals.policyRevision = "policy-2")],
    ["another grant", "approval_invalid", (w) => (w.approvals.grantRevision = "grant-2")],
    ["expired", "approval_invalid", (w) => w.clock.advance(3_600_000)],
    ["stale state", "stale_state", (w) => w.delays.set("queue-1", 1)],
    ["stale second step", "stale_state", (w) => w.delays.set("queue-2", 1)],
    ["gone", "not_found", (w) => w.delays.delete("queue-1")],
    ["grant revoked", "policy_denied", (w) => w.directory.revokeAll()],
    ["policy denies", "policy_denied", (w) => (w.authorizer.rule = () => false)],
    ["live provider", "operation_disabled", (w) => (w.cloud.synthetic = false)],
  ];
  for (const [name, expected, change] of cases) {
    const w = world();
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    w.approve(stored, "apr_test");
    const answer = change(w);
    const approvalRef = answer === "apr_other" ? answer : "apr_test";
    const attempt = w.executor.execute(w.context(), { planRef: stored.ref, approvalRef });
    await assert.rejects(w.clock.drive(attempt), code(expected), name);
    assert.deepEqual(w.cloud.changes, [], name);
    assert.equal(w.executor.receipt(w.context(), stored.ref).status, "validated", name);
  }
});

void test("an approval for another version of a plan does not count", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const other = await w.plan("queue.pair", queueRef, { delay: 6 });
  w.approve(other, "apr_other");
  const use = { planRef: stored.ref, approvalRef: "apr_other" };
  await assert.rejects(
    w.clock.drive(w.executor.execute(w.context(), use)),
    code("approval_invalid"),
  );
  // One approval is good for one plan and one run.
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "succeeded");
  await assert.rejects(w.run(stored), code("conflict"));
  assert.equal(w.cloud.changes.length, 2);
  for (const field of ["projectKey", "environment"] as const) {
    const context = w.context({ [field]: field === "projectKey" ? "borealis" : "preview" });
    assert.throws(() => w.executor.receipt(context, stored.ref), code("policy_denied"));
  }
});

const PATCH = "PATCH ";

void test("what a fault leaves behind is reported as it is, and nothing is sent twice", async () => {
  type Row = [Fault, string, string[], number[]];
  const rows: Row[] = [
    [{ on: PATCH, kind: "status", status: 403 }, "failed", ["refused", "not_started"], [0, 0]],
    [{ on: PATCH, kind: "status", status: 409 }, "failed", ["refused", "not_started"], [0, 0]],
    [{ on: PATCH, kind: "unsent" }, "failed", ["refused", "not_started"], [0, 0]],
    [{ on: PATCH, kind: "lost_after" }, "succeeded", ["verified", "verified"], [5, 6]],
    [
      { on: PATCH, kind: "error_after", status: 502 },
      "succeeded",
      ["verified", "verified"],
      [5, 6],
    ],
    [{ on: PATCH, kind: "lost_before" }, "unknown", ["sent", "not_started"], [0, 0]],
    [{ on: PATCH, kind: "status", status: 500 }, "unknown", ["sent", "not_started"], [0, 0]],
    [
      { on: PATCH, skip: 1, kind: "status", status: 403 },
      "recovery_required",
      ["verified", "refused"],
      [5, 0],
    ],
    [{ on: PATCH, skip: 1, kind: "lost_before" }, "unknown", ["verified", "sent"], [5, 0]],
    [{ on: PATCH, skip: 1, kind: "lost_after" }, "succeeded", ["verified", "verified"], [5, 6]],
  ];
  for (const [fault, status, steps, delays] of rows) {
    const w = world();
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    w.cloud.faults.push(fault);
    const receipt = await w.run(stored);
    const name = JSON.stringify(fault);
    assert.equal(receipt.status, status, name);
    assert.deepEqual(states(receipt), steps, name);
    assert.deepEqual(w.now(), delays, name);
    assert.equal(new Set(w.cloud.changes).size, w.cloud.changes.length, name);
    await assert.rejects(w.run(stored), code("conflict"), name);
  }
});

void test("elapsed time and unchanged state do not release an unresolved write", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const other = await w.plan("queue.pair", queueRef, { delay: 7 });
  w.cloud.faults.push({ on: PATCH, kind: "lost_before" });
  assert.equal((await w.run(stored)).status, "unknown");
  await assert.rejects(w.run(other), code("conflict"));
  await assert.rejects(w.recover(stored.ref), code("conflict"));
  assert.equal((await w.reconcile(stored.ref)).status, "unknown");

  w.clock.advance(300_000);
  const settled = await w.reconcile(stored.ref);
  assert.equal(settled.status, "unknown");
  assert.deepEqual(states(settled), ["sent", "not_started"]);
  assert.match(settled.reason ?? "", /manual reconciliation required/);
  await assert.rejects(w.run(other), code("conflict"));
  assert.equal(w.cloud.changes.length, 1);
});

void test("a late effect is found, and a foreign one is never explained away", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.cloud.faults.push({ on: PATCH, kind: "lost_before" });
  await w.run(stored);
  w.delays.set("queue-1", 5);
  const late = await w.reconcile(stored.ref);
  assert.equal(late.status, "recovery_required");
  assert.deepEqual(states(late), ["verified", "not_started"]);

  const v = world();
  const second = await v.plan("queue.pair", queueRef, { delay: 5 });
  v.cloud.faults.push({ on: PATCH, kind: "lost_before" });
  await v.run(second);
  v.delays.set("queue-1", 3);
  v.clock.advance(3_000_000);
  assert.equal((await v.reconcile(second.ref)).status, "unknown");
});

void test("an accepted change that never shows stays unknown", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.cloud.faults.push({
    ...{ on: "GET ", skip: 3, kind: "run" },
    run: () => void w.delays.set("queue-1", 0),
  });
  const receipt = await w.run(stored);
  // The first look after the change sees the old value, and so do all the others.
  assert.equal(receipt.status, "unknown");
  w.clock.advance(3_000_000);
  assert.equal((await w.reconcile(stored.ref)).status, "unknown");
});

void test("an approval that ends between two steps stops the plan", async () => {
  type W = ReturnType<typeof world>;
  const ends: Record<string, (w: W, approvalRef: string) => void> = {
    revoked: (w, approvalRef) => w.approvals.revoked.add(approvalRef),
    expired: (w) => {
      w.clock.advance(11_000);
    },
    "state changed": (w) => w.delays.set("queue-2", 9),
  };
  for (const [name, end] of Object.entries(ends)) {
    const w = world({ planMs: 10_000 });
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    const run = () => {
      end(w, `apr_${stored.ref}`);
    };
    w.cloud.faults.push({ on: PATCH, kind: "run", run });
    const receipt = await w.run(stored);
    assert.equal(receipt.status, "recovery_required", name);
    assert.deepEqual(states(receipt), ["verified", "not_started"], name);
    assert.equal(w.cloud.changes.length, 1, name);
  }
});

void test("a plan stopped halfway is undone by its own approved recovery", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(stored)).status, "recovery_required");
  const recovery = await w.recover(stored.ref);
  assert.deepEqual(
    recovery.plan.steps.map(({ id }) => id),
    ["undo_render"],
  );
  assert.equal((await w.run(recovery)).status, "succeeded");
  assert.deepEqual(w.now(), [0, 0]);
  // Its resources are free again.
  assert.equal(
    (await w.run(await w.plan("queue.pair", queueRef, { delay: 5 }))).status,
    "succeeded",
  );
});

void test("a recovery that fails halfway can be planned again", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  await w.run(stored);
  const first = await w.recover(stored.ref);
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(first)).status, "recovery_required");
  assert.deepEqual(w.now(), [5, 0]);
  await assert.rejects(w.recover(first.ref), code("invalid_request"));
  // Nobody else gets in before the rest is undone.
  const other = await w.plan("queue.pair", queueRef, { delay: 7 });
  await assert.rejects(w.run(other), code("conflict"));

  const second = await w.recover(stored.ref);
  assert.deepEqual(
    second.plan.steps.map(({ id }) => id),
    ["undo_render"],
  );
  assert.equal((await w.run(second)).status, "succeeded");
  assert.deepEqual(w.now(), [0, 0]);
  assert.equal(w.executor.receipt(w.context(), first.ref).status, "failed");
  const next = await w.plan("queue.pair", queueRef, { delay: 5 });
  assert.equal((await w.run(next)).status, "succeeded");
});

void test("a failed recovery gives a stopped plan its resources back", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(stored)).status, "recovery_required");
  const first = await w.recover(stored.ref);
  w.cloud.faults.push({ on: PATCH, kind: "status", status: 403 });
  assert.equal((await w.run(first)).status, "failed");
  const early = await w.plan("queue.one", queueRef, { delay: 7 });
  await assert.rejects(w.run(early), code("conflict"));
  const unapproved = await w.recover(stored.ref);
  const use = { planRef: unapproved.ref, approvalRef: "apr_none" };
  await assert.rejects(
    w.clock.drive(w.executor.execute(w.context(), use)),
    code("approval_invalid"),
  );
  const other = await w.plan("queue.one", queueRef, { delay: 7 });
  await assert.rejects(w.run(other), code("conflict"));
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
});

void test("a recovery does not overwrite what somebody else changed", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  await assert.rejects(w.recover(stored.ref), code("conflict"));
  await w.run(stored);
  w.delays.set("queue-1", 8);
  await assert.rejects(w.recover(stored.ref), code("stale_state"));
  w.delays.set("queue-1", 5);
  const recovery = await w.recover(stored.ref);
  w.delays.set("queue-1", 8);
  await assert.rejects(w.run(recovery), code("stale_state"));
  assert.deepEqual(w.now(), [8, 6]);
});

void test("an interrupted executor is continued without sending again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plans-"));
  try {
    for (const where of ["before the request", "after the request", "after the result"] as const) {
      const journal = join(dir, `${where.replaceAll(" ", "-")}.db`);
      const w = world({ journal });
      const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
      const context = w.context();
      const use = w.approve(stored);
      // The process ends: from some point on, nothing it does has an effect any more.
      const crash = () => {
        w.journal.close();
      };
      if (where === "after the result")
        w.cloud.faults.push({ on: "GET ", skip: 3, kind: "run", run: crash });
      else {
        w.cloud.faults.push(
          where === "before the request"
            ? { on: PATCH, kind: "lost_before" }
            : { on: PATCH, kind: "run", run: () => undefined },
        );
        const append = w.audit.append.bind(w.audit);
        w.audit.append = (event) => {
          if (event.kind === "result" && event.operationId === "queues.update") crash();
          return append(event);
        };
      }
      await assert.rejects(w.clock.drive(w.executor.execute(context, use)), where);

      // A new process with the same provider and the same journal.
      const next = setup([pair], w.cloud, { journal });
      next.directory
        .add("atlas", queueRef, "queue_id", "queue-1")
        .add("atlas", deadRef, "queue_id", "queue-2");
      next.clock.advance(w.clock.now() - next.clock.now());
      const again = next.approvals;
      again.allow(approvalUse(stored.plan, use.approvalRef));
      await again.consume(context, approvalUse(stored.plan, use.approvalRef));
      const other = { planRef: stored.ref, approvalRef: "apr_other" };
      if (where !== "before the request") {
        const swapped = next.executor.execute(next.context(), other);
        await assert.rejects(next.clock.drive(swapped), code("approval_invalid"), where);
      }
      // The old lease still holds, because the old process might be alive.
      const early = next.executor.execute(next.context(), use);
      await assert.rejects(next.clock.drive(early), code("conflict"), where);
      next.clock.advance(100_000);
      const receipt = await next.clock.drive(next.executor.execute(next.context(), use));
      if (where === "before the request") assert.equal(receipt.status, "unknown");
      else {
        assert.equal(receipt.status, "succeeded", where);
        assert.deepEqual(w.now(), [5, 6]);
      }
      assert.equal(new Set(w.cloud.changes).size, w.cloud.changes.length, where);
      next.journal.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("two executors cannot run plans for the same resource at once", async () => {
  const w = world();
  const one = await w.plan("queue.pair", queueRef, { delay: 5 });
  const two = await w.plan("queue.pair", queueRef, { delay: 7 });
  const use = w.approve(one);
  const runs = await w.clock.drive(
    Promise.allSettled([
      w.executor.execute(w.context(), use),
      w.executor.execute(w.context(), use),
      w.executor.execute(w.context(), w.approve(two)),
    ]),
  );
  assert.deepEqual(
    runs.map(({ status }) => status),
    ["fulfilled", "rejected", "rejected"],
  );
  assert.deepEqual(w.now(), [5, 6]);
  assert.equal(w.cloud.changes.length, 2);
  await assert.rejects(w.run(two), code("stale_state"));
});

void test("an executor that lost its lease writes nothing more", async () => {
  const w = world();
  const { ref, status } = await w.plan("queue.pair", queueRef, { delay: 5 });
  const old = w.journal.acquire({ ref, status }, ["r"], 0, 100);
  assert.throws(() => w.journal.acquire({ ref, status }, ["r"], 99, 200), code("conflict"));
  const fresh = w.journal.acquire({ ref, status }, ["r"], 100, 200);
  const event = { kind: "approval", approvalRef: "apr_x" } as const;
  assert.throws(() => {
    w.journal.append(old, 150, event);
  }, code("conflict"));
  assert.throws(() => {
    w.journal.append(fresh, 200, event);
  }, code("conflict"));
  w.journal.append(fresh, 150, event);
  w.journal.finish(fresh, 150, "failed", null);
  assert.throws(() => w.journal.acquire({ ref, status }, ["r"], 300, 400), code("conflict"));
});

void test("a stored plan that was edited is not used", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plans-"));
  try {
    const journal = join(dir, "plans.db");
    const w = world({ journal });
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    const db = new DatabaseSync(journal);
    db.exec(`UPDATE plans SET body = replace(body, '"delivery_delay":5', '"delivery_delay":9')`);
    await assert.rejects(w.run(stored), code("plan_mismatch"));
    assert.deepEqual(w.cloud.changes, []);
    db.exec("PRAGMA user_version = 9");
    db.close();
    w.journal.close();
    assert.throws(() => new PlanJournal(journal), /another version/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("without evidence a change is not made, or stays in doubt", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const append = w.audit.append.bind(w.audit);
  w.audit.append = (event) =>
    event.kind === "reconciliation" ? Promise.reject(new Error("full")) : append(event);
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "unknown");
  assert.match(receipt.reason ?? "", /audit_unavailable/);
  w.audit.append = append;
  assert.equal((await w.reconcile(stored.ref)).status, "recovery_required");
});

void test("a receipt names the version and manifest of its operation, also after an update", async () => {
  const entries = MANIFEST.list().map((entry) => ({
    ...entry,
    descriptor: { ...entry.descriptor, version: 3 },
  }));
  const manifest = new OperationManifest(entries);
  const w = world({ manifest });
  const stored = await w.plan("queue.one", queueRef, { delay: 5 });
  const append = w.audit.append.bind(w.audit);
  w.audit.append = (event) =>
    event.kind === "reconciliation" ? Promise.reject(new Error("full")) : append(event);
  assert.equal((await w.run(stored)).status, "unknown");
  w.audit.append = append;
  const seen = () =>
    w.audit.events.map((one) => [one.kind, one.operationVersion, one.manifestDigest]);
  const sent = seen();
  assert.ok(sent.length > 1);
  for (const [, version, digest] of sent) {
    assert.deepEqual([version, digest], [3, manifest.digest]);
  }

  // The program was updated, and its manifest does not have the operation any more.
  const id = stored.plan.steps[0]?.operationId;
  const updated = new OperationManifest(entries.filter(({ descriptor }) => descriptor.id !== id));
  const { directory, journal, clock, authorizer, approvals, artifacts, audit } = w;
  const ports = { directory, journal, clock };
  const staleReader = new ChangePlanner({
    ...ports,
    kinds: [pair, one],
    client: w.client,
    authorizer,
    manifest: updated,
  });
  const wrongOrigin = new PlanExecutor({
    ...ports,
    planner: staleReader,
    mutations: w.client,
    approvals,
    artifacts,
    audit,
    manifestDigest: updated.digest,
  });
  const refused = await clock.drive(wrongOrigin.reconcile(w.context(), stored.ref));
  assert.equal(refused.status, "unknown");
  assert.match(refused.reason ?? "", /malformed_response/);
  assert.equal(w.cloud.changes.length, 1);
  const client = new CloudflareTransport({
    ...{ directory, clock, authorizer, audit, manifest: updated, http: w.cloud },
    broker: new FixtureBroker(),
  });
  const planner = new ChangePlanner({
    ...{ ...ports, kinds: [pair, one], client, authorizer, manifest: updated },
  });
  assert.deepEqual(planner.originOf("queues.get"), {
    ...{ operationVersion: 3, manifestDigest: updated.digest },
  });
  const executor = new PlanExecutor({
    ...{ ...ports, planner, mutations: client, approvals, artifacts, audit },
    manifestDigest: updated.digest,
  });
  const settled = await clock.drive(executor.reconcile(w.context(), stored.ref));
  assert.equal(settled.status, "succeeded");
  const last = w.audit.events.findLast(({ kind }) => kind === "reconciliation");
  assert.deepEqual([last?.operationVersion, last?.manifestDigest], [1, null]);
  const history = w.journal.load(stored.plan.projectKey, stored.ref)?.events ?? [];
  const intent = history.find(({ kind }) => kind === "intent");
  const verified = history.find(({ kind }) => kind === "verified");
  assert.equal(intent?.kind === "intent" && intent.operationVersion, 3);
  assert.equal(verified?.kind === "verified" && verified.readManifest, updated.digest);
  assert.deepEqual(verified?.kind === "verified" && verified.reads, [
    { operationId: "queues.get", operationVersion: 3 },
  ]);
});

void test("a plan made for other operations is not carried out", async () => {
  const w = world({ manifestDigest: `sha256:${"0".repeat(64)}` });
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  await assert.rejects(w.run(stored), code("plan_mismatch"));
  assert.deepEqual(w.cloud.changes, []);
});

void test("an unexpected fault while sending leaves the plan unknown", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.client.mutate = () => Promise.reject(new Error("canary-message"));
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "unknown");
  assert.ok(!JSON.stringify(receipt).includes("canary-message"));
});

void test("a grant that changes while planning, or a list with a gap, makes no plan", async () => {
  const kind = (plan: ChangeKind["plan"]): ChangeKind => ({ ...one, kind: "queue.odd", plan });
  for (const field of ["policyRevision", "grantRevision"] as const) {
    const w = world({}, [
      kind((input) => {
        w.authorizer[field] = "changed";
        if (field === "grantRevision") w.directory.revision = "changed";
        return one.plan(input);
      }),
    ]);
    await assert.rejects(w.plan("queue.odd", queueRef, { delay: 5 }), code("policy_denied"), field);
  }
  const w = world({}, [
    kind(async (input) => {
      await input.reader.read("queues.list", fixtureRef({ kind: "account", alias: "main" }));
      return one.plan(input);
    }),
  ]);
  w.cloud.gap = 1;
  await assert.rejects(w.plan("queue.odd", queueRef, { delay: 5 }), code("provider_unavailable"));
  w.cloud.gap = 0;
  assert.equal((await w.plan("queue.odd", queueRef, { delay: 5 })).status, "validated");
});

void test("provider values enter a request only when it is sent", async () => {
  const kind: ChangeKind = {
    ...{ ...one, kind: "queue.filled" },
    plan: ({ target }) => {
      const first = step(target, 5, 0);
      const settings = {
        delivery_delay: 6,
        id: { $id: "queue_id", of: { ...queueRef } },
        list: [{ $see: "settings", of: { ...queueRef }, output: "seen" }],
      };
      const second = { ...step(deadRef, 6, 0), body: { settings } };
      return Promise.resolve({ steps: [first, second], impact, recoveryLimits: [] });
    },
  };
  const w = world({}, [kind]);
  const stored = await w.plan("queue.filled", queueRef, { delay: 5 });
  assert.ok(!JSON.stringify(stored.plan).includes("queue-1"));
  assert.equal((await w.run(stored)).status, "succeeded");
  const sent = w.cloud.requests.filter(({ method }) => method === "PATCH").at(-1)?.body;
  assert.deepEqual(JSON.parse(sent as string), {
    settings: { delivery_delay: 6, id: "queue-1", list: ["value-1"] },
  });
});

void test("a provider value that is gone stops the step before it is sent", async () => {
  const see = (output: string) => ({ $see: "settings", of: { ...queueRef }, output });
  for (const output of ["other", "constructor"]) {
    const kind: ChangeKind = {
      ...{ ...one, kind: "queue.filled" },
      plan: ({ target }) => {
        const settings = { delivery_delay: 5, value: see(output) };
        const steps = [{ ...step(target, 5, 0), body: { settings } }];
        return Promise.resolve({ steps, impact, recoveryLimits: [] });
      },
    };
    const w = world({}, [kind]);
    const receipt = await w.run(await w.plan("queue.filled", queueRef, { delay: 5 }));
    assert.equal(receipt.status, "failed");
    assert.match(receipt.reason ?? "", /stale_state/);
    assert.deepEqual(w.cloud.changes, []);
  }
});

void test("a step that is in place but unhealthy stops the plan, and an unused one is left", async () => {
  let problem: string | null = "unhealthy";
  const inert = { recoverability: "inert", recovery: null } as const;
  const kind = (first: StepDraft): ChangeKind => ({
    ...{ ...one, kind: "queue.checked" },
    observers: { settings: async (...args) => ({ ...(await settings(...args)), problem }) },
    plan: () =>
      Promise.resolve({ steps: [first, step(deadRef, 6, 0)], impact, recoveryLimits: [] }),
  });
  const w = world({}, [kind(step(queueRef, 5, 0))]);
  const stored = await w.plan("queue.checked", queueRef, { delay: 5 });
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "recovery_required");
  assert.match(receipt.reason ?? "", /unhealthy/);
  assert.deepEqual(w.now(), [5, 0]);
  problem = null;
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(w.now(), [0, 0]);

  const v = world({}, [kind({ ...step(queueRef, 5, 0), ...inert })]);
  const second = await v.plan("queue.checked", queueRef, { delay: 5 });
  assert.equal((await v.run(second)).status, "succeeded");
  const recovery = await v.recover(second.ref);
  assert.deepEqual(
    recovery.plan.steps.map(({ id }) => id),
    ["undo_render_dead"],
  );
  assert.ok(recovery.plan.recoveryLimits.includes("step render leaves something unused behind"));

  // If only the unused part exists, nothing is in effect and nothing needs recovery.
  const u = world({}, [kind({ ...step(queueRef, 5, 0), ...inert })]);
  const third = await u.plan("queue.checked", queueRef, { delay: 5 });
  u.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await u.run(third)).status, "failed");
});

/** `queue.pair` whose observer finds fault with it as long as `ill.problem` says so. */
const checkedPair = (ill: { problem: string | null }): ChangeKind => ({
  ...{ ...pair, kind: "queue.checked" },
  observers: { settings: async (...args) => ({ ...(await settings(...args)), ...ill }) },
});

void test("a crash right after a refused step does not lead to a second attempt", async () => {
  for (const [skip, status] of [
    [0, "failed"],
    [1, "recovery_required"],
  ] as const) {
    const w = world();
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    w.cloud.faults.push({ on: PATCH, skip, kind: "status", status: 403 });
    const { journal } = w;
    const append = journal.append.bind(journal);
    const finish = journal.finish.bind(journal);
    let isGone = false;
    journal.append = (...input) => {
      if (isGone) throw new Error("crash");
      append(...input);
      const [, , event] = input;
      isGone = event.kind === "result" && event.result === "refused";
    };
    journal.finish = () => {
      throw new Error("crash");
    };
    const context = w.context();
    const use = w.approve(stored);
    await assert.rejects(w.clock.drive(w.executor.execute(context, use)), /crash/);
    Object.assign(journal, { append, finish });
    const requests = w.cloud.changes.length;
    assert.equal(requests, skip + 1);

    w.clock.advance(100_000);
    const receipt = await w.clock.drive(w.executor.execute(w.context(), use));
    assert.equal(receipt.status, status);
    assert.deepEqual(states(receipt)[skip], "refused");
    assert.equal(w.cloud.changes.length, requests);
    assert.deepEqual(w.now(), skip === 0 ? [0, 0] : [5, 0]);
  }
});

void test("a problem that was stored before a crash still stops the plan", async () => {
  for (const isLast of [false, true]) {
    const ill = { problem: isLast ? null : "unhealthy" };
    const w = world({}, [checkedPair(ill)]);
    const stored = await w.plan("queue.checked", queueRef, { delay: 5 });
    if (isLast) {
      const run = () => void (ill.problem = "unhealthy");
      w.cloud.faults.push({ on: PATCH, skip: 1, kind: "run", run });
    }
    const finish = w.journal.finish.bind(w.journal);
    w.journal.finish = () => {
      throw new Error("crash");
    };
    await assert.rejects(w.run(stored), /crash/);
    w.journal.finish = finish;
    w.clock.advance(100_000);
    const receipt = await w.reconcile(stored.ref);
    assert.equal(receipt.status, "recovery_required");
    assert.match(receipt.reason ?? "", /unhealthy/);
    assert.equal((await w.recover(stored.ref)).status, "validated");
  }
});

void test("a recovery goes all the way back also when that does not help", async () => {
  const ill = { problem: null as string | null };
  const w = world({}, [checkedPair(ill)]);
  const stored = await w.plan("queue.checked", queueRef, { delay: 5 });
  assert.equal((await w.run(stored)).status, "succeeded");
  ill.problem = "unhealthy";
  const receipt = await w.run(await w.recover(stored.ref));
  assert.equal(receipt.status, "succeeded");
  assert.match(
    receipt.reason ?? "",
    /^restored, but not healthy: .*undo_render_dead.*undo_render:/,
  );
  assert.deepEqual(w.now(), [0, 0]);
  assert.equal(w.executor.receipt(w.context(), stored.ref).status, "failed");
  ill.problem = null;
  const next = await w.plan("queue.checked", queueRef, { delay: 6 });
  const repaired = await w.run(next);
  assert.deepEqual([repaired.status, repaired.reason], ["succeeded", null]);
});

void test("a stopped plan is free again once somebody else brought everything back", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  await w.run(stored);
  const first = await w.recover(stored.ref);
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(first)).status, "recovery_required");
  assert.equal((await w.reconcile(stored.ref)).status, "succeeded");

  const v = world();
  const second = await v.plan("queue.pair", queueRef, { delay: 5 });
  v.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await v.run(second)).status, "recovery_required");
  const attempt = await v.recover(second.ref);
  v.cloud.faults.push({ on: PATCH, kind: "status", status: 403 });
  assert.equal((await v.run(attempt)).status, "failed");
  assert.equal((await v.reconcile(second.ref)).status, "recovery_required");
  const other = await v.plan("queue.one", queueRef, { delay: 7 });
  await assert.rejects(v.run(other), code("conflict"));

  v.delays.set("queue-1", 0);
  await assert.rejects(v.recover(second.ref), code("conflict"));
  const cleared = await v.reconcile(second.ref);
  assert.equal(cleared.status, "failed");
  assert.match(cleared.reason ?? "", /nothing of it is in place/);
  const changes = v.cloud.changes.length;
  assert.equal(
    (await v.run(await v.plan("queue.one", queueRef, { delay: 7 }))).status,
    "succeeded",
  );
  assert.equal(v.cloud.changes.length, changes + 1);
});

void test("nobody can start to undo a plan while somebody looks whether it is gone", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(stored)).status, "recovery_required");
  const attempt = await w.recover(stored.ref);
  const approval = w.approve(attempt);
  let meanwhile: Promise<unknown> = Promise.resolve();
  w.cloud.faults.push({
    ...{ on: "GET /accounts", kind: "run" },
    run: () => {
      meanwhile = assert.rejects(w.executor.execute(w.context(), approval), code("conflict"));
    },
  });
  // It is still in place, so the plan keeps waiting and keeps its queues.
  assert.equal((await w.reconcile(stored.ref)).status, "recovery_required");
  await meanwhile;
  const other = await w.plan("queue.one", queueRef, { delay: 7 });
  await assert.rejects(w.run(other), code("conflict"));
  assert.equal(
    (await w.clock.drive(w.executor.execute(w.context(), approval))).status,
    "succeeded",
  );
  assert.deepEqual(w.now(), [0, 0]);
});

void test("an old plan to undo something does not undo what came later", async () => {
  const w = world();
  const stored = await w.plan("queue.one", queueRef, { delay: 5 });
  await w.run(stored);
  const old = await w.recover(stored.ref);
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.equal(
    (await w.run(await w.plan("queue.one", queueRef, { delay: 5 }))).status,
    "succeeded",
  );
  const changes = w.cloud.changes.length;
  await assert.rejects(w.run(old), code("conflict"));
  assert.equal(w.cloud.changes.length, changes);
  assert.deepEqual(w.now(), [5, 0]);
  // The refusal keeps no lock.
  assert.equal(
    (await w.run(await w.plan("queue.one", queueRef, { delay: 8 }))).status,
    "succeeded",
  );
});

void test("what no observer sees is checked again before the approval and each step", async () => {
  const asked: unknown[] = [];
  let left = Infinity;
  const kind: ChangeKind = {
    ...{ ...pair, kind: "queue.proven" },
    recheck: async ({ target, spec: { delay }, state, reader }) => {
      const now = await reader.observe("settings", target);
      asked.push([target.alias, delay, state?.["delay"], now?.["delay"]]);
      if ((left -= 1) < 0) throw new ConnectorError("conflict", "the proof is gone");
    },
  };
  const w = world({}, [kind]);
  const stored = await w.plan("queue.proven", queueRef, { delay: 5 });
  assert.equal(asked.length, 0);
  const isCurrent = () => w.clock.drive(w.planner.planIsCurrent(w.context(), stored.plan.digest));
  assert.equal(await isCurrent(), true);
  left = 0;
  assert.equal(await isCurrent(), false);
  left = 1;
  await assert.rejects(w.run(stored), code("conflict"));
  assert.deepEqual(w.cloud.changes, []);
  // The approval was not used, so the plan can still run. It stops before the second step.
  left = 3;
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "recovery_required");
  assert.match(receipt.reason ?? "", /the proof is gone/);
  assert.deepEqual(w.now(), [5, 0]);
  const before = asked.length;
  assert.deepEqual(asked.at(-1), ["render", 5, 0, 5]);
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.equal(asked.length, before);
});

void test("an error that a change kind did not expect stays inside", async () => {
  const fault = { on: false };
  const breaks = () => {
    if (fault.on) throw new Error("canary-secret");
  };
  const kinds: ChangeKind[] = [
    { ...pair, kind: "queue.recheck", recheck: () => Promise.resolve().then(breaks) },
    {
      ...{ ...pair, kind: "queue.observer" },
      observers: {
        settings: (...input) => {
          breaks();
          return pair.observers["settings"]?.(...input) as Promise<Observation>;
        },
      },
    },
    {
      ...{ ...pair, kind: "queue.plan" },
      plan: (input) => {
        breaks();
        return pair.plan(input);
      },
    },
  ];
  const isClean = (error: unknown) =>
    code("internal_error")(error) && !String((error as Error).stack).includes("canary");
  for (const { kind } of kinds) {
    fault.on = false;
    const w = world({}, kinds);
    const stored = await w.plan(kind, queueRef, { delay: 5 });
    fault.on = true;
    if (kind !== "queue.recheck") {
      await assert.rejects(w.plan(kind, queueRef, { delay: 5 }), isClean, kind);
    }
    if (kind === "queue.plan") continue;
    await assert.rejects(w.run(stored), isClean, kind);
    const asked = w.planner.planIsCurrent(w.context(), stored.plan.digest);
    await assert.rejects(w.clock.drive(asked), isClean, kind);
    assert.deepEqual(w.cloud.changes, []);
  }
});

void test("clearing a plan also clears stopped attempts to undo it", async () => {
  const ill = { problem: null as string | null };
  const w = world({}, [checkedPair(ill)]);
  const stored = await w.plan("queue.checked", queueRef, { delay: 5 });
  w.cloud.faults.push({
    ...{ on: PATCH, skip: 1, kind: "run" },
    run: () => void (ill.problem = "unhealthy"),
  });
  assert.equal((await w.run(stored)).status, "recovery_required");
  const attempt = await w.recover(stored.ref);
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(attempt)).status, "recovery_required");
  w.delays.set("queue-1", 0);
  assert.equal((await w.reconcile(stored.ref)).status, "failed");
  assert.equal(w.executor.receipt(w.context(), attempt.ref).status, "failed");
  ill.problem = null;
  assert.equal(
    (await w.run(await w.plan("queue.pair", queueRef, { delay: 7 }))).status,
    "succeeded",
  );
});

void test("of two steps on one thing the first tells what was there before", async () => {
  const ill = { problem: null as string | null };
  const w = world({}, [
    {
      ...{ ...checkedPair(ill), kind: "queue.twice" },
      plan: ({ target }) =>
        Promise.resolve({
          steps: [step(target, 5, 0), { ...step(target, 6, 5), id: "again" }],
          ...{ impact, recoveryLimits: [] },
        }),
    },
  ]);
  const stored = await w.plan("queue.twice", queueRef, { delay: 5 });
  w.cloud.faults.push({
    ...{ on: PATCH, skip: 1, kind: "run" },
    run: () => void (ill.problem = "unhealthy"),
  });
  assert.equal((await w.run(stored)).status, "recovery_required");
  w.delays.set("queue-1", 5);
  assert.equal((await w.reconcile(stored.ref)).status, "recovery_required");
  w.delays.set("queue-1", 0);
  assert.equal((await w.reconcile(stored.ref)).status, "failed");
});

void test("a stopped attempt to undo is not cleared on its own", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const run = () => void w.delays.set("queue-2", 9);
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "run", run });
  assert.equal((await w.run(stored)).status, "succeeded");
  const attempt = await w.recover(stored.ref);
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(attempt)).status, "recovery_required");
  // The undo step was itself undone by hand. That says nothing about the first plan.
  w.delays.set("queue-2", 6);
  assert.equal((await w.reconcile(attempt.ref)).status, "recovery_required");
  const other = await w.plan("queue.pair", queueRef, { delay: 7 });
  await assert.rejects(w.run(other), code("conflict"));
});

void test("undoing has its own risk and notes", async () => {
  const good = step(queueRef, 5, 0);
  const recovery = good.recovery ?? assert.fail();
  const cases = [
    [{}, "DEV_WRITE", ["what else undoing step render does was not described"]],
    [{ notes: [] }, "DEV_WRITE", []],
    [{ risk: "HIGH", notes: ["messages are deleted"] }, "HIGH", ["messages are deleted"]],
    [{ risk: "READ", notes: [] }, "DEV_WRITE", []],
  ] as const;
  for (const [more, risk, notes] of cases) {
    const kind: ChangeKind = {
      ...{ ...one, kind: "queue.asymmetric" },
      plan: () =>
        Promise.resolve({
          steps: [{ ...good, recovery: { ...recovery, ...more } }],
          impact: { ...impact, notes: ["about the way there"], quota: "one", cost: "none" },
          recoveryLimits: ["what was sent stays sent"],
        }),
    };
    const w = world({}, [kind]);
    const stored = await w.plan("queue.asymmetric", queueRef, { delay: 5 });
    assert.equal(stored.plan.risk, "DEV_WRITE");
    await w.run(stored);
    const { plan } = await w.recover(stored.ref);
    assert.equal(plan.risk, risk);
    assert.deepEqual(plan.impact, { affects: [], notes, quota: null, cost: null });
    assert.ok(plan.recoveryLimits.includes("what was sent stays sent"));
  }
  const kind: ChangeKind = {
    ...{ ...one, kind: "queue.risky" },
    plan: () => {
      const back = { ...recovery, risk: "DEV_WRITE" as const };
      const steps = [{ ...good, risk: "HIGH" as const, recovery: back }];
      return Promise.resolve({ steps, impact, recoveryLimits: [] });
    },
  };
  const w = world({}, [kind]);
  const stored = await w.plan("queue.risky", queueRef, { delay: 5 });
  await w.run(stored);
  assert.equal((await w.recover(stored.ref)).plan.risk, "HIGH");
});

void test("an artifact with other bytes is not sent", async () => {
  const digest = `sha256:${"1".repeat(64)}` as const;
  const files = [{ name: "worker.js", contentType: "application/javascript", digest }];
  const w = world({}, [
    {
      ...{ ...one, kind: "queue.files" },
      plan: () =>
        Promise.resolve({
          steps: [{ ...step(queueRef, 5, 0), files }],
          ...{ impact, recoveryLimits: [] },
        }),
    },
  ]);
  const stored = await w.plan("queue.files", queueRef, { delay: 5 });
  w.artifacts.files.set(digest, Buffer.from("other"));
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.reason ?? "", /plan_mismatch/);
  assert.deepEqual(w.cloud.changes, []);
});

void test("states are compared by what a change expects", () => {
  assert.ok(covers({ a: 1, b: { c: [1], d: 2 } }, { b: { c: [1] } }));
  assert.ok(!covers({ b: { c: [1, 2] } }, { b: { c: [1] } }));
  assert.ok(!covers(null, { a: null }));
  assert.ok(!covers({}, { a: null }));
  assert.ok(covers(null, null));
  assert.ok(!covers({ a: 1 }, null));
  assert.deepEqual(apply({ a: { b: 1, c: 2 } }, { a: { b: 3 } }), { a: { b: 3, c: 2 } });
  assert.equal(apply({ a: 1 }, null), null);
  assert.deepEqual(differences({ "a/b": { c: 1 } }, { "a/b": { c: 2, d: 3 } }), [
    { path: "/a~1b/c", before: 1, after: 2 },
    { path: "/a~1b/d", before: null, after: 3 },
  ]);
  assert.deepEqual(differences({ a: 1 }, null), [{ path: "/", before: { a: 1 }, after: null }]);
});

void test("a request that provably never left ends its step, whatever the target looks like", async () => {
  /** The process stops right after the record of step `at` was stored. */
  const interrupted = async (at: number) => {
    const w = world();
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    const { append, finish } = w.journal;
    let intents = 0;
    w.journal.append = (lease, now, event) => {
      append.call(w.journal, lease, now, event);
      if (event.kind === "intent" && (intents += 1) === at) throw new Error("crash");
    };
    w.journal.finish = () => {
      throw new Error("crash");
    };
    await assert.rejects(w.run(stored), /crash/);
    Object.assign(w.journal, { append, finish });
    w.clock.advance(100_000);
    // Somebody made the same change by hand.
    w.delays.set(`queue-${at}`, at === 1 ? 5 : 6);
    return { w, stored };
  };

  const { w, stored } = await interrupted(1);
  const sent = w.cloud.changes.length;
  w.audit.isUnsent = true;
  const receipt = await w.reconcile(stored.ref);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.reason ?? "", /never sent/);
  assert.equal(w.clock.pending, 0);
  assert.deepEqual(states(receipt), ["not_applied", "not_started"]);
  assert.equal(w.cloud.changes.length, sent);
  const [asked] = w.audit.asked;
  assert.deepEqual(
    [asked?.approvalRef, asked?.planDigest, asked?.operationId, asked?.target],
    [`apr_${stored.ref}`, stored.plan.digest, "queues.update", queueRef],
  );
  assert.deepEqual({ digest: asked?.beforeDigest }, stored.plan.steps[0]?.before);
  // The resources are free again.
  const next = await w.plan("queue.pair", queueRef, { delay: 7 });
  assert.equal((await w.run(next)).status, "succeeded");

  // An earlier step is in place, so there is something to undo.
  const second = await interrupted(2);
  second.w.audit.isUnsent = true;
  const half = await second.w.reconcile(second.stored.ref);
  assert.equal(half.status, "recovery_required");
  assert.deepEqual(states(half), ["verified", "not_applied"]);

  // Signed, or not known: only the provider can tell.
  for (const isUnsent of [false, null, undefined, "yes"] as const) {
    const again = await interrupted(2);
    if (isUnsent === undefined) Object.assign(again.w.audit, { closeUnsent: undefined });
    else again.w.audit.isUnsent = isUnsent as boolean | null;
    const read = await again.w.reconcile(again.stored.ref);
    assert.equal(read.status, "succeeded", String(isUnsent));
  }
});

void test("a log that never answers does not hold up a reconciliation", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const { append, finish } = w.journal;
  w.journal.append = (lease, now, event) => {
    append.call(w.journal, lease, now, event);
    if (event.kind === "intent") throw new Error("crash");
  };
  w.journal.finish = () => {
    throw new Error("crash");
  };
  await assert.rejects(w.run(stored), /crash/);
  Object.assign(w.journal, { append, finish });
  w.clock.advance(100_000);
  w.audit.closeUnsent = () => new Promise<boolean>(() => undefined);
  assert.equal((await w.reconcile(stored.ref)).status, "unknown");
  assert.equal(w.clock.pending, 0);
});

void test("a step that has an answer is never called unsent", async () => {
  const w = world();
  w.audit.isUnsent = true;
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.audit.asked, []);
});

void test("a stop holds back every change that is not signed yet", async () => {
  const start = async () => {
    const w = world();
    const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
    const stop = new AbortController();
    const run = () =>
      w.clock.drive(w.executor.execute(w.context(), w.approve(stored), stop.signal));
    return { w, stored, stop, run };
  };
  // Before the approval is used, the plan stays as it is.
  const early = await start();
  early.stop.abort();
  await assert.rejects(early.run(), code("cancelled"));
  assert.equal(early.w.executor.receipt(early.w.context(), early.stored.ref).status, "validated");
  assert.equal((await early.w.run(early.stored)).status, "succeeded");

  // Between the last question to the gate and the signature, the first or the second time.
  for (const [at, status, changed] of [
    [1, "failed", []],
    [2, "recovery_required", [5]],
  ] as const) {
    const { w, stop, run } = await start();
    const confirm = w.approvals.confirm.bind(w.approvals);
    let asked = 0;
    w.approvals.confirm = async (...input) => {
      const answer = await confirm(...input);
      if ((asked += 1) === at) stop.abort();
      return answer;
    };
    const receipt = await run();
    assert.equal(receipt.status, status);
    assert.match(receipt.reason ?? "", /^cancelled/);
    assert.equal(w.cloud.changes.length, changed.length);

    // The same, but the step is already recorded.
    const late = await start();
    let intents = 0;
    const append = late.w.audit.append.bind(late.w.audit);
    late.w.audit.append = (event) => {
      if (event.kind === "intent" && event.operationId === "queues.update") {
        if ((intents += 1) === at) late.stop.abort();
      }
      return append(event);
    };
    const recorded = await late.run();
    assert.equal(recorded.status, status);
    assert.equal(recorded.steps[at - 1]?.state, "refused");
    assert.equal(late.w.cloud.changes.length, changed.length);
  }

  // One that was sent is followed to its end.
  const { w, stop, run } = await start();
  w.cloud.faults.push({
    ...{ on: PATCH, kind: "run" },
    run: () => {
      stop.abort();
    },
  });
  const receipt = await run();
  assert.equal(receipt.status, "recovery_required");
  assert.deepEqual(states(receipt), ["verified", "not_started"]);
});

void test("a plan is closed only while nobody runs it and nothing of it began", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const other = await w.plan("queue.one", queueRef, { delay: 6 });
  const close = (ref: string) => w.executor.close(w.context(), ref);

  // Another executor is in its first reads, and the plan still looks untouched.
  const consume = w.approvals.consume.bind(w.approvals);
  w.approvals.consume = async (...input) => {
    assert.equal(w.executor.receipt(w.context(), stored.ref).status, "validated");
    await assert.rejects(close(stored.ref), code("conflict"));
    // One that shares a resource can be closed all the same.
    assert.equal((await close(other.ref)).status, "failed");
    return consume(...input);
  };
  assert.equal((await w.run(stored)).status, "succeeded");
  w.approvals.consume = consume;
  await assert.rejects(close(stored.ref), code("conflict"));

  // Closed first: an executor that saw the plan before that cannot start it.
  const third = await w.plan("queue.pair", queueRef, { delay: 7 });
  const sent = w.cloud.changes.length;
  assert.match((await close(third.ref)).reason ?? "", /closed before it began/);
  assert.equal((await close(third.ref)).status, "failed");
  await assert.rejects(w.run(third), code("conflict"));
  assert.throws(() => w.journal.acquire(third, [], w.clock.now(), Infinity), code("conflict"));
  assert.equal(w.cloud.changes.length, sent);

  // A way back that is closed leaves the plan it was for as it was, and another one can run.
  const back = await w.recover(stored.ref);
  assert.equal((await close(back.ref)).status, "failed");
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  const foreign = w.context({ projectKey: "borealis" });
  await assert.rejects(w.executor.close(foreign, third.ref), code("policy_denied"));
  // Nobody ends a plan that they could not have made. Every target counts.
  const fourth = await w.plan("queue.pair", queueRef, { delay: 8 });
  w.authorizer.rule = ({ target }) => target?.alias !== deadRef.alias;
  await assert.rejects(close(fourth.ref), code("policy_denied"));
  w.authorizer.rule = () => true;
  assert.equal((await w.run(fourth)).status, "succeeded");
});

void test("a stopped plan keeps its resources if the lease ends while it is looked at", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const other = await w.plan("queue.one", queueRef, { delay: 6 });
  w.cloud.faults.push({ on: PATCH, skip: 1, kind: "status", status: 403 });
  assert.equal((await w.run(stored)).status, "recovery_required");
  // A person brings the first target back. The process then sleeps right after it has read that.
  w.delays.set("queue-1", 0);
  const settle = w.journal.settle.bind(w.journal);
  w.journal.settle = (ref, by, now, lease) => {
    settle(ref, by, now + 200_000, lease);
  };
  await assert.rejects(w.reconcile(stored.ref), code("conflict"));
  w.journal.settle = settle;
  assert.equal(w.executor.receipt(w.context(), stored.ref).status, "recovery_required");
  await assert.rejects(w.run(other), code("conflict"));
  assert.equal((await w.reconcile(stored.ref)).status, "failed");
  assert.equal((await w.run(other)).status, "succeeded");
});

void test("a policy without an answer is a refusal", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  w.authorizer.authorize = () => Promise.resolve(undefined as never);
  await assert.rejects(w.executor.close(w.context(), stored.ref), code("policy_denied"));
});

void test("an executor that was overtaken frees nothing of its successor", async () => {
  const w = world();
  const stored = await w.plan("queue.pair", queueRef, { delay: 5 });
  const other = await w.plan("queue.one", queueRef, { delay: 6 });
  const targets = [`atlas/${refKey(queueRef)}`];
  const now = w.clock.now();
  const first = w.journal.acquire(stored, targets, now, now + 1000);
  const second = w.journal.acquire(stored, targets, now + 1000, now + 90_000);
  assert.throws(() => {
    w.journal.settle(stored.ref, null, now + 1000, first);
  }, code("conflict"));
  w.journal.release(first);
  await assert.rejects(w.run(other), code("conflict"));
  w.journal.release(second);
  assert.equal((await w.run(other)).status, "succeeded");
});

void test("requests of plans match the pinned baseline", async (t) => {
  const PATCH = "PATCH /accounts/";
  const run =
    (kind: string, fault?: Fault, isUndone = false) =>
    async () => {
      const w = world();
      const stored = await w.plan(kind, queueRef, { delay: 5 });
      if (fault !== undefined) w.cloud.faults.push(fault);
      return tally(w, stored, isUndone);
    };
  await matchBaseline(t, new URL("baseline.json", import.meta.url), {
    oneStep: run("queue.one"),
    twoSteps: run("queue.pair"),
    undone: run("queue.pair", undefined, true),
    lostAnswer: run("queue.pair", { on: PATCH, kind: "lost_after" }),
    lostRequest: run("queue.pair", { on: PATCH, kind: "lost_before" }),
    refused: run("queue.pair", { on: PATCH, kind: "status", status: 400 }),
    secondStepRefused: run("queue.pair", { on: PATCH, skip: 1, kind: "status", status: 400 }),
    neverSent: run("queue.one", { on: PATCH, kind: "unsent" }),
  });
});
