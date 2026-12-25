import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChangeKind, PlanJournal } from "../../../src/change/planner/index.ts";
import { storageKinds } from "../../../src/change/storage/index.ts";
import { workerKinds } from "../../../src/change/workers/index.ts";
import { type Context, type Outcome, succeed } from "../../../src/core/contracts/index.ts";
import { fixtureProvenance, fixtureRef } from "../../../src/core/fixtures/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import {
  type AdmittedCall,
  CATALOGUE,
  manifestView,
  Registry,
  schemaProblems,
} from "../../../src/mcp/registry/index.ts";
import {
  artifactRefFor,
  CHANGE_TOOL_IDS,
  changeAdapters,
  CONFIGURABLE,
  Connector,
  HOST_TOOLS,
  planRefFor,
  withChanges,
} from "../../../src/mcp/server/index.ts";
import { answer, grant, id } from "../../identity/grants/world.ts";
import { uuid, world as workerWorld } from "../../change/workers/provider.ts";
import { queue, setUp } from "./hosted.ts";

// Plans through the whole connector. Only the provider is made up.

interface Plan {
  planRef: string;
  planDigest: string;
  state: string;
  risk: string;
  steps: {
    step: string;
    effect: string;
    recovery: string | null;
    differences: { path: string; before: string; after: string }[];
  }[];
  notes: string[];
}
const dataOf = (outcome: Outcome<unknown>): unknown => {
  assert.equal(outcome.status, "ok", JSON.stringify(outcome));
  return outcome.data;
};
const planIn = (outcome: Outcome<unknown>) => dataOf(outcome) as Plan;
const refOf = (outcome: Outcome<unknown>) =>
  (dataOf(outcome) as { baselineRef: string }).baselineRef;

const at = { resourceAlias: "jobs-queue", scopeAlias: "shared" };
const wanted = { deliveryDelay: 5, paused: false, retentionSeconds: 60 };
const READ_QUEUES = ["queues.get"];

async function queues(over: Parameters<typeof grant>[0] = {}, isOn = true) {
  const journal = new PlanJournal(":memory:");
  const changes = { kinds: storageKinds([]), journal };
  const host = await setUp(
    {
      allowedToolIds: CHANGE_TOOL_IDS,
      allowedOperationIds: ["change.plan", ...READ_QUEUES],
      resourceAliases: ["jobs-queue"],
      ...over,
    },
    [queue("jobs-queue", "alpha-jobs")],
    { permissions: ["Queues Read"], ...(isOn ? { changes } : {}) },
  );
  const { http } = host;
  const settings = { delivery_delay: 0, delivery_paused: false, message_retention_period: 60 };
  const before = http.respond;
  http.respond = (request) => {
    if (!request.url.endsWith(`/queues/${id("queue jobs-queue")}`))
      return before(request, new AbortController().signal);
    const result = { queue_id: id("queue jobs-queue"), queue_name: "alpha-jobs", settings };
    return Promise.resolve(answer({ success: true, errors: [], result }));
  };
  const baseline = async (context: Partial<Context> = {}) =>
    host.invoke("get_change_baseline", { ...at, changeKind: "queue.configure" }, context);
  const configure = (baselineRef: string, to: object = wanted, kind = "queue.configure") =>
    host.invoke("configure_resource", { ...at, baselineRef, change: { kind, to } });
  return { ...host, journal, settings, baseline, configure };
}

test("a change is planned from its baseline, and nothing is changed", async () => {
  const { http, baseline, configure, invoke, journal, logged } = await queues();
  const start = dataOf(await baseline()) as {
    baselineRef: string;
    exists: boolean;
    fields: object[];
  };
  assert.equal(start.exists, true);
  assert.deepEqual(start.fields, [
    { path: "/deliveryDelay", value: "0" },
    { path: "/paused", value: "false" },
    { path: "/retentionSeconds", value: "60" },
  ]);
  const outcome = await configure(start.baselineRef);
  const plan = planIn(outcome);
  assert.deepEqual([plan.state, plan.steps.length], ["validated", 1]);
  assert.deepEqual(plan.steps[0]?.differences, [
    { path: "/deliveryDelay", before: "0", after: "5" },
  ]);
  assert.deepEqual(
    [plan.steps[0].effect, typeof plan.steps[0].recovery],
    ["compensable", "string"],
  );
  assert.ok(outcome.provenance.requests > 0);
  // It is the planner's plan, whatever a tool calls it.
  const stored = journal.load("alpha", `pln_${plan.planDigest.slice(7, 39)}`);
  assert.equal(stored?.plan.requestedBy, "model-a");
  assert.equal(planRefFor(stored.ref), plan.planRef);
  assert.deepEqual(dataOf(await invoke("get_change_plan", { planRef: plan.planRef })), plan);
  assert.ok(http.requests.every(({ method }) => method === "GET"));
  assert.deepEqual(logged, []);
});

test("a plan needs a present baseline and the right words", async () => {
  const { http, settings, baseline, configure } = await queues();
  const old = refOf(await baseline());
  settings.delivery_delay = 9;
  assert.equal((await configure(old)).error?.code, "stale_state");
  const now = refOf(await baseline());
  assert.notEqual(now, old);
  // Nothing exists at this reference, but the queue does.
  assert.equal((await configure("state_does-not-exist")).error?.code, "stale_state");
  assert.equal((await configure("plan_AAAAAAAAAAAAAAAAAAAAAA")).error?.code, "invalid_request");
  assert.equal((await configure(`${now.slice(0, -1)}_`)).error?.code, "invalid_request");
  const sent = http.requests.length;
  for (const [kind, to] of [
    ["queue.configure", { ...wanted, more: 1 }],
    ["queue.configure", { ...wanted, deliveryDelay: -1 }],
    ["queue.consumer", wanted],
    ["queue.delete", {}],
    ["worker.deploy", { releaseRef: `sha256:${"0".repeat(64)}`, trafficPercent: 100 }],
  ] as const)
    assert.equal((await configure(now, to, kind)).error?.code, "invalid_request", kind);
  assert.equal(http.requests.length, sent);
  // The schema has it and this host does not.
  const [kind, to] = ["zone.setting", { value: "on" }] as const;
  assert.equal((await configure(now, to, kind)).error?.code, "invalid_request");
});

test("a grant for reading does not plan, and nobody sees the plan of another project", async () => {
  const reader = await queues({ allowedOperationIds: READ_QUEUES });
  assert.equal((await reader.baseline()).error?.code, "policy_denied");
  assert.equal(reader.http.requests.length, 0);

  const host = await queues();
  const plan = planIn(await host.configure(refOf(await host.baseline())));
  const foreign = { ...at, resourceAlias: "other-queue", changeKind: "queue.configure" };
  assert.equal((await host.invoke("get_change_baseline", foreign)).error?.code, "policy_denied");
  const other = planRefFor(`pln_${"0".repeat(32)}`);
  assert.equal((await host.invoke("get_change_plan", { planRef: other })).error?.code, "not_found");
  const stranger = { projectKey: "beta", principalId: "model-b" };
  const got = await host.invoke("get_change_plan", { planRef: plan.planRef }, stranger);
  assert.equal(got.data, null);

  // A grant that no longer covers the queue no longer shows its plan.
  host.world.load(
    grant({
      revision: 2,
      ...{ allowedToolIds: CHANGE_TOOL_IDS, resourceAliases: ["api-dev"] },
      allowedOperationIds: ["change.plan", ...READ_QUEUES],
    }),
  );
  const later = await host.invoke("get_change_plan", { planRef: plan.planRef });
  assert.equal(later.error?.code, "policy_denied");
});

test("without change kinds the host offers no plan tool", async () => {
  const { connector, world, baseline } = await queues({}, false);
  const offered = connector.tools(world.context()).map(({ name }) => name);
  assert.deepEqual(
    offered.filter((name) => CHANGE_TOOL_IDS.includes(name)),
    [],
  );
  assert.equal((await baseline()).data, null);
});

function workers() {
  const w = workerWorld();
  const kinds = workerKinds({ store: w.store, health: () => Promise.resolve("healthy") });
  const tools = HOST_TOOLS.filter(({ id: own }) => CHANGE_TOOL_IDS.includes(own));
  const operations = manifestView(MANIFEST);
  const adapterFor = changeAdapters({
    ...{ kinds, client: w.client, directory: w.directory, authorizer: w.authorizer },
    ...{ journal: w.journal, manifest: MANIFEST, clock: w.clock },
  });
  const allowed = { allowed: true, reason: "ok", policyRevision: "p1", grantRevision: "g1" };
  const connector = new Connector({
    ...{ registry: new Registry(tools, operations), clock: w.clock, audit: w.audit, adapterFor },
    ...{ evidenceClass: "synthetic", log: () => undefined },
    grant: ({ projectKey, principalId, environment }) => ({
      ...{ projectKey, principalId, environment, revision: "g1" },
      ...{ allowedToolIds: new Set(CHANGE_TOOL_IDS), expiresAt: "2099-01-01T00:00:00.000Z" },
    }),
    authorize: () => Promise.resolve(allowed),
  });
  const invoke = (tool: string, input: object, signal?: AbortSignal) =>
    w.clock.drive(connector.invoke(tool, input, w.context(), signal));
  const where = { scopeAlias: "main" };
  const traffic = async () =>
    refOf(
      await invoke("get_change_baseline", {
        ...{ ...where, resourceAlias: "api", changeKind: "worker.deploy" },
      }),
    );
  return { ...w, invoke, traffic, on: { ...where, workerAlias: "api" } };
}

test("a release is planned, and undone by a plan of its own", async () => {
  const w = workers();
  const { releaseRef } = await w.build();
  const plan = planIn(
    await w.invoke("deploy_worker", {
      ...{ ...w.on, artifactRef: artifactRefFor(releaseRef) },
      ...{ baselineRef: await w.traffic(), trafficPercent: 10 },
    }),
  );
  assert.deepEqual(
    plan.steps.map(({ step, effect }) => [step, effect]),
    [
      ["upload", "inert"],
      ["deploy", "reversible"],
    ],
  );
  // Neither the plan nor its names look like an ID that has to be hidden.
  assert.ok(!JSON.stringify(plan).includes("[provider-id]"));
  const early = await w.invoke("plan_recovery", { planRef: plan.planRef });
  assert.equal(early.error?.code, "conflict");

  const stored = w.journal.load("atlas", `pln_${plan.planDigest.slice(7, 39)}`)!;
  assert.equal((await w.run(stored)).status, "succeeded");
  const now = planIn(await w.invoke("get_change_plan", { planRef: plan.planRef }));
  assert.equal(now.state, "succeeded");
  const back = planIn(await w.invoke("plan_recovery", { planRef: plan.planRef }));
  assert.notEqual(back.planRef, plan.planRef);
  assert.deepEqual([back.state, back.steps.length], ["validated", 1]);
});

test("a rollback is planned to a version with a name", async () => {
  const w = workers();
  const input = { ...w.on, baselineRef: await w.traffic(), knownVersionAlias: "api-v1" };
  const outcome = await w.invoke("rollback_worker", input);
  const plan = planIn(outcome);
  assert.deepEqual(
    plan.steps.map(({ step }) => step),
    ["roll_back"],
  );
  assert.ok(!JSON.stringify(outcome).includes(uuid(1)));
  const wrong = await w.invoke("rollback_worker", { ...input, knownVersionAlias: "api-v9" });
  assert.equal(wrong.data, null);
});

test("a cancelled call reads no further", async () => {
  const w = workers();
  const sent = w.cloud.requests.length;
  const stop = new AbortController();
  stop.abort();
  const input = { scopeAlias: "main", resourceAlias: "api", changeKind: "worker.deploy" };
  assert.equal((await w.invoke("get_change_baseline", input, stop.signal)).data, null);
  assert.equal(w.cloud.requests.length, sent);
});

/** One made-up kind under the name of a real one, over a client that stands for a live one. */
function odd() {
  const w = workerWorld();
  const long = "x".repeat(300);
  const state = {
    note: long,
    ...Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}`, i])),
  };
  let reads = 0;
  let onRead = () => {};
  const seen: (AbortSignal | undefined)[] = [];
  const read = <T>(_: Context, call: { operationId: string }, signal?: AbortSignal) => {
    reads += 1;
    onRead();
    seen.push(signal);
    const provenance = {
      ...{ ...fixtureProvenance({ id: call.operationId, version: 1 }), requests: 1 },
      evidenceClass: "observed" as const,
    };
    return Promise.resolve(succeed({} as T, provenance));
  };
  const target = fixtureRef({ kind: "queue", alias: "jobs" });
  const kind: ChangeKind = {
    ...{ kind: "queue.configure", targetKind: "queue", baseline: "settings" },
    spec: { type: "object", additionalProperties: true },
    observers: {
      settings: async (reader, one) => {
        await reader.read("queues.get", one);
        await reader.read("queues.get", one);
        return { state };
      },
    },
    plan: () => {
      const call = {
        ...{ operationId: "queues.update", target, params: {}, files: [] },
        ...{ body: { settings: {} }, observer: "settings", expected: { note: "y" } },
      };
      const step = { ...call, id: "one", summary: long, recoverability: "compensable" as const };
      const recovery = { ...call, expected: { note: long }, summary: "back" };
      const impact = { affects: [], notes: Array<string>(21).fill("n"), quota: null, cost: null };
      return Promise.resolve({ steps: [{ ...step, recovery }], impact, recoveryLimits: [] });
    },
  };
  const adapters = changeAdapters({
    ...{ kinds: [kind], client: { read }, directory: w.directory, authorizer: w.authorizer },
    ...{ journal: w.journal, manifest: MANIFEST, clock: w.clock },
  });
  const run = (
    name: string,
    input: Record<string, unknown>,
    over = {},
    stop = new AbortController(),
  ) => {
    const descriptor = HOST_TOOLS.find((one) => one.id === name)!;
    const call = {
      tool: { descriptor },
      context: w.context(over),
      input,
    } as unknown as AdmittedCall;
    return adapters(name)!(call, stop.signal);
  };
  const where = { resourceAlias: "jobs", scopeAlias: "main" };
  const baseline = (stop?: AbortController) =>
    run("get_change_baseline", { ...where, changeKind: "queue.configure" }, {}, stop);
  const count = () => reads;
  const on = (does: () => void) => void (onRead = does);
  return { ...w, run, where, baseline, count, on, seen };
}

test("what is cut is named, and live data is not called synthetic", async () => {
  const w = odd();
  const start = await w.baseline();
  assert.deepEqual(
    [start.status, start.provenance.coverage.missing, start.provenance.evidenceClass],
    ["partial", ["state/fields", "state/values"], "observed"],
  );
  assert.equal(start.provenance.requests, 2);
  const { baselineRef } = start.data as { baselineRef: string };
  const change = { kind: "queue.configure", to: {} };
  const findingRef = "fnd_example01";
  const made = await w.run("configure_resource", { ...w.where, baselineRef, findingRef, change });
  const missing = ["plan/notes", "plan/summaries", "plan/values"];
  assert.deepEqual([made.status, made.provenance.coverage.missing], ["partial", missing]);
  const { planRef, planDigest } = made.data as Plan;
  const stored = w.journal.load("atlas", `pln_${planDigest.slice(7, 39)}`);
  assert.equal(stored?.plan.intent?.findingRef, findingRef);

  // No request is needed to read it, and it is still about live data.
  const again = await w.run("get_change_plan", { planRef });
  assert.deepEqual([again.provenance.requests, again.provenance.evidenceClass], [0, "observed"]);
  const elsewhere = await w.run("get_change_plan", { planRef }, { environment: "production" });
  assert.equal(elsewhere.error?.code, "not_found");
  const short = await w.run("get_change_plan", { planRef: "plan_AAAAAAAAAAAA" });
  assert.equal(short.error?.code, "invalid_request");
});

test("a call that is cancelled halfway reads no further", async () => {
  const w = odd();
  const stop = new AbortController();
  w.on(() => {
    stop.abort();
  });
  assert.equal((await w.baseline(stop)).error?.code, "cancelled");
  assert.deepEqual([w.count(), w.seen], [1, [stop.signal]]);
});

test("the tools are closed, and none of them creates, deletes or carries out", () => {
  const tools = withChanges(CATALOGUE).filter(({ id: own }) => CHANGE_TOOL_IDS.includes(own));
  assert.equal(tools.length, 6);
  for (const tool of tools) {
    const draft = CATALOGUE.find(({ id: own }) => own === tool.id)!;
    assert.deepEqual(schemaProblems(tool.inputSchema, "input"), []);
    assert.deepEqual(schemaProblems(tool.outputSchema, "output"), []);
    assert.equal(tool.version, draft.version + 1);
    assert.ok(["READ", "PLAN"].includes(tool.risk));
  }
  assert.deepEqual(
    CONFIGURABLE.filter((kind) => /create|delete|deploy|rollback|migrat|secret/.test(kind)),
    [],
  );
  assert.throws(() => withChanges(CATALOGUE.slice(1, 5)), /not in the catalogue/);
});
