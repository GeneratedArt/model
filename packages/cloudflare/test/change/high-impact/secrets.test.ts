import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorError, type ErrorCode, type ResourceRef } from "@generatedart/cloudflare";
import {
  FixtureApprovals,
  FixtureAudit,
  FixtureAuthorizer,
  fixtureContext,
  fixtureRef,
  VirtualClock,
} from "@generatedart/cloudflare/core/fixtures";
import { structuredDigest } from "@generatedart/contracts";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import {
  rotationApproval,
  SecretRotator,
  type RotationPlan,
  type VaultEntry,
} from "@generatedart/cloudflare/change/high-impact";

const NEW = "canary-new-secret-value";
const OLD = "canary-old-secret-value";
const worker = fixtureRef({ alias: "api" });
const request = {
  ...{ worker, secretAlias: "mail-key", vaultRef: "vlt_new1", previousRef: "vlt_old1" },
};
const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);

function world() {
  const clock = new VirtualClock();
  const audit = new FixtureAudit();
  const authorizer = new FixtureAuthorizer();
  authorizer.rule = () => true;
  const approvals = new FixtureApprovals();
  const entry = (fields: Partial<VaultEntry> = {}): VaultEntry => ({
    ...{ resource: worker, secretAlias: "mail-key", isUsable: true, isInUse: false },
    ...{ keptUntil: "2026-03-01T00:00:00.000Z", ...fields },
  });
  const entries = new Map<string, unknown>([
    ["vlt_new1", entry()],
    ["vlt_old1", entry({ isInUse: true })],
  ]);
  // The values are only here, on the far side of the channel.
  const values = new Map([
    ["vlt_new1", NEW],
    ["vlt_old1", OLD],
  ]);
  const provider = new Map([["MAIL_KEY", OLD]]);
  const channel = {
    live: false,
    /** How often it was asked anything. */
    reads: 0,
    puts: 0,
    workers: [] as string[],
    answer: "stored" as "stored" | "refused" | "unknown" | "throw",
    onPut: () => undefined as unknown,
    names: () => {
      channel.reads += 1;
      return Promise.resolve([...provider.keys()]);
    },
    inUse: () => {
      channel.reads += 1;
      const [ref = null] =
        [...values].find(([, value]) => value === provider.get("MAIL_KEY")) ?? [];
      return Promise.resolve(ref);
    },
    put: async (
      _context: unknown,
      call: { worker: ResourceRef; name: string; vaultRef: string },
    ) => {
      channel.puts += 1;
      channel.workers.push(call.worker.alias);
      await channel.onPut();
      if (channel.answer !== "refused") provider.set(call.name, values.get(call.vaultRef) ?? "");
      if (channel.answer === "stored") {
        for (const [ref, one] of entries) {
          entries.set(ref, { ...(one as VaultEntry), isInUse: ref === call.vaultRef });
        }
      }
      if (channel.answer === "throw") throw new Error(`failed with ${NEW}`);
      return channel.answer;
    },
  };
  const health = { state: "healthy" as "healthy" | "unhealthy" | "unknown" };
  const rotator = new SecretRotator({
    secrets: [{ worker, alias: "mail-key", name: "MAIL_KEY" }],
    vault: { describe: (ref) => Promise.resolve((entries.get(ref) ?? null) as VaultEntry | null) },
    health: () => Promise.resolve(health.state),
    ...{ channel, authorizer, approvals, audit, clock },
  });
  const context = fixtureContext();
  const approve = (plan: RotationPlan, name = "apr_owner") => {
    approvals.allow(rotationApproval(plan, name));
    return name;
  };
  return {
    ...{ clock, audit, authorizer, approvals, entries, entry, provider, channel, health },
    ...{ rotator, context, approve },
  };
}

void test("a secret is rotated and put back, and its value is seen by nobody", async () => {
  const { rotator, context, approve, provider, audit, channel } = world();
  const plan = await rotator.plan(context, request);
  assert.equal(plan.risk, "HIGH");
  assert.deepEqual(
    [plan.version, plan.operationId, plan.manifestDigest, plan.evidenceClass],
    [2, "workers.secrets.put", MANIFEST.digest, "synthetic"],
  );
  assert.equal(channel.puts, 0);
  const result = await rotator.run(context, plan, approve(plan));
  assert.equal(result.status, "rotated");
  assert.equal(result.evidenceClass, "synthetic");
  assert.equal(provider.get("MAIL_KEY"), NEW);

  const back = await rotator.undo(context, plan);
  assert.equal(back.vaultRef, "vlt_old1");
  await assert.rejects(rotator.run(context, back, "apr_owner"), code("policy_denied"));
  assert.equal(provider.get("MAIL_KEY"), NEW);
  assert.equal((await rotator.run(context, back, approve(back, "apr_back"))).status, "rotated");
  assert.equal(provider.get("MAIL_KEY"), OLD);

  assert.deepEqual(
    audit.events.map(({ kind, status }) => `${kind} ${status}`),
    ["intent pending", "result ok", "intent pending", "result ok"],
  );
  const { descriptor } = MANIFEST.get("workers.secrets.put");
  for (const event of audit.events) {
    assert.deepEqual(
      [event.operationVersion, event.manifestDigest],
      [descriptor.version, MANIFEST.digest],
    );
  }
  const text = JSON.stringify([plan, result, back, audit.events]);
  assert.ok(!text.includes("canary"));
  // The log names neither the vault entry nor the secret.
  assert.ok(!JSON.stringify(audit.events).includes("vlt_"));
});

void test("without a way back, or with a value that is not for it, there is no plan", async () => {
  type World = ReturnType<typeof world>;
  const cases: readonly [string, (env: World) => void, object, RegExp][] = [
    ["unknown new value", ({ entries }) => entries.delete("vlt_new1"), {}, /no new value/],
    ["unknown old value", ({ entries }) => entries.delete("vlt_old1"), {}, /no old value/],
    [
      "old value destroyed",
      ({ entries, entry }) => entries.set("vlt_old1", entry({ isInUse: true, isUsable: false })),
      ...([{}, /old value cannot be used/] as const),
    ],
    [
      "old value about to go",
      ({ entries, entry }) =>
        entries.set("vlt_old1", entry({ isInUse: true, keptUntil: "2026-01-02T00:00:00.000Z" })),
      ...([{}, /old value is kept/] as const),
    ],
    [
      "another Worker's value",
      ({ entries, entry }) =>
        entries.set("vlt_new1", entry({ resource: { ...worker, alias: "site" } })),
      ...([{}, /no new value/] as const),
    ],
    [
      "another secret's value",
      ({ entries, entry }) => entries.set("vlt_new1", entry({ secretAlias: "pay-key" })),
      ...([{}, /no new value/] as const),
    ],
    [
      "a vault that returns a value",
      ({ entries, entry }) => entries.set("vlt_new1", { ...entry(), value: NEW }),
      ...([{}, /no new value/] as const),
    ],
    [
      "an old value that is not the one in use",
      ({ entries, entry }) => entries.set("vlt_old1", entry()),
      ...([{}, /not the one in use/] as const),
    ],
    ["no old value named", () => undefined, { previousRef: null }, /no old value was named/],
    ["the same value", () => undefined, { previousRef: "vlt_new1" }, /is the old one/],
    ["no such secret", ({ provider }) => provider.clear(), {}, /has no such secret/],
  ];
  for (const [name, change, fields, reason] of cases) {
    const env = world();
    change(env);
    await assert.rejects(
      env.rotator.plan(env.context, { ...request, ...fields }),
      (error) => code("conflict", reason)(error) && !String(error).includes("canary"),
      name,
    );
    assert.equal(env.channel.puts, 0);
  }
  const fresh = world();
  fresh.provider.clear();
  const plan = await fresh.rotator.plan(fresh.context, { ...request, previousRef: null });
  await assert.rejects(fresh.rotator.undo(fresh.context, plan), code("conflict", /go back to/));
});

void test("malformed, unregistered and foreign requests are refused", async () => {
  const { rotator, context, authorizer, channel } = world();
  const ask = (fields: object) => rotator.plan(context, { ...request, ...fields });
  await assert.rejects(ask({ value: NEW }), code("invalid_request"));
  await assert.rejects(ask({ vaultRef: NEW }), code("invalid_request"));
  await assert.rejects(ask({ secretAlias: "pay-key" }), code("policy_denied", /not registered/));
  const site: ResourceRef = { ...worker, alias: "site" };
  await assert.rejects(ask({ worker: site }), code("policy_denied", /not registered/));
  await assert.rejects(
    ask({ worker: { ...worker, environment: "preview" } }),
    code("policy_denied", /environment/),
  );
  await assert.rejects(rotator.plan({ ...context }, request), ConnectorError);
  authorizer.rule = () => false;
  await assert.rejects(ask({}), code("policy_denied", /refused/));
  // Nobody was asked for the names of a Worker's secrets either.
  assert.deepEqual([channel.puts, channel.reads], [0, 0]);
});

void test("only the approved plan runs, once, while everything still holds", async () => {
  type World = ReturnType<typeof world>;
  const cases: readonly [string, ErrorCode, (env: World, plan: RotationPlan) => unknown][] = [
    ["no approval", "policy_denied", (env) => env.approvals.revoked.add("apr_owner")],
    ["another value", "plan_mismatch", (_, plan) => ({ ...plan, vaultRef: "vlt_old1" })],
    [
      "another digest",
      "policy_denied",
      ({ context }) => fixtureContext({ ...context, projectKey: "b" }),
    ],
    [
      "another person",
      "policy_denied",
      ({ context }) => fixtureContext({ ...context, principalId: "agent:b" }),
    ],
    [
      "a new policy",
      "approval_invalid",
      ({ approvals }) => (approvals.policyRevision = "policy-9"),
    ],
    ["a value that is gone", "stale_state", ({ entries }) => entries.delete("vlt_old1")],
    [
      "another value in use by now",
      "stale_state",
      ({ entries, entry }) => entries.set("vlt_old1", entry()),
    ],
    ["a live channel", "operation_disabled", ({ channel }) => (channel.live = true)],
    ["policy says no", "policy_denied", ({ authorizer }) => (authorizer.rule = () => false)],
    ["no log", "audit_unavailable", ({ audit }) => (audit.broken = true)],
    [
      "too late",
      "approval_invalid",
      ({ clock }) => clock.drive(new Promise<void>((done) => clock.after(3_600_000, done))),
    ],
  ];
  for (const [name, expected, change] of cases) {
    const env = world();
    const plan = await env.rotator.plan(env.context, request);
    env.approve(plan);
    const changed = (await change(env, plan)) as object | undefined;
    const isPlan = typeof changed === "object" && "schema" in changed;
    const isContext = typeof changed === "object" && "principalId" in changed;
    await assert.rejects(
      env.rotator.run(
        isContext ? (changed as typeof env.context) : env.context,
        isPlan ? (changed as RotationPlan) : plan,
        "apr_owner",
      ),
      code(expected),
      name,
    );
    assert.equal(env.channel.puts, 0, name);
    assert.equal(env.provider.get("MAIL_KEY"), OLD, name);
  }

  const env = world();
  const plan = await env.rotator.plan(env.context, request);
  env.approve(plan);
  // Two at the same moment, and one afterwards.
  let inner: Promise<unknown> = Promise.resolve();
  env.channel.onPut = () => {
    inner = assert.rejects(env.rotator.run(env.context, plan, "apr_owner"), code("conflict"));
    return inner;
  };
  await env.rotator.run(env.context, plan, "apr_owner");
  await inner;
  await assert.rejects(env.rotator.run(env.context, plan, "apr_owner"), code("stale_state"));
  // Even if the vault forgot that, the approval was used.
  env.entries.set("vlt_old1", env.entry({ isInUse: true }));
  await assert.rejects(env.rotator.run(env.context, plan, "apr_owner"), code("policy_denied"));
  assert.equal(env.channel.puts, 1);
});

void test("what cannot be proven is not reported as rotated", async () => {
  for (const [answer, state, expected] of [
    ["refused", "healthy", "refused"],
    ["unknown", "healthy", "unknown"],
    ["throw", "healthy", "unknown"],
    ["stored", "unhealthy", "unhealthy"],
    ["stored", "unknown", "unhealthy"],
  ] as const) {
    const env = world();
    env.channel.answer = answer;
    env.health.state = state;
    const plan = await env.rotator.plan(env.context, request);
    const result = await env.rotator.run(env.context, plan, env.approve(plan));
    assert.equal(result.status, expected, `${answer} ${state}`);
    assert.ok(!JSON.stringify([result, env.audit.events]).includes("canary"));
  }
  const env = world();
  env.channel.onPut = () => (env.audit.broken = true);
  const plan = await env.rotator.plan(env.context, request);
  assert.equal((await env.rotator.run(env.context, plan, env.approve(plan))).status, "unknown");
});

void test("an approval of a rotation names which value it is about", async () => {
  const { rotator, context } = world();
  const plan = await rotator.plan(context, request);
  const digest = (fields: Partial<RotationPlan>) =>
    rotationApproval({ ...plan, ...fields }, "apr_x").binding.steps[0]?.requestDigest;
  const all = [{}, { vaultRef: "vlt_new2" }, { secretAlias: "other" }].map(digest);
  assert.equal(new Set(all).size, 3);
});

void test("changing a plan or request while it is used has no effect", async () => {
  const other = "site";
  for (const when of ["check", "intent"] as const) {
    const env = world();
    const mine = { ...request, worker: { ...worker } };
    const asked = env.rotator.plan(env.context, mine);
    mine.worker.alias = other;
    const plan = structuredClone(await asked);
    assert.equal(plan.worker.alias, "api");
    const change = () => Object.assign(plan.worker, { alias: other });
    const append = env.audit.append.bind(env.audit);
    env.audit.append = (event) => {
      if (when === "intent") change();
      return append(event);
    };
    const running = env.rotator.run(env.context, plan, env.approve(structuredClone(plan)));
    if (when === "check") change();
    assert.equal((await running).status, "rotated");
    assert.deepEqual(env.channel.workers, ["api"], when);
    assert.ok(!JSON.stringify(env.audit.events).includes(other));
  }
});

void test("a plan of another manifest does not run, and what it began can be settled", async () => {
  const { rotator, context, approve, channel, provider } = world();
  const { digest: _, ...content } = await rotator.plan(context, request);
  const other = { ...content, manifestDigest: structuredDigest("x/v1", {}) };
  const plan: RotationPlan = {
    ...other,
    digest: structuredDigest("cloudflare-secret-rotation/v2", other),
  };
  const before = channel.reads;
  const refused = code("plan_mismatch", /another manifest/);
  await assert.rejects(rotator.run(context, plan, approve(plan)), refused);
  assert.deepEqual([channel.puts, channel.reads], [0, before]);
  // An open change blocks its Worker, so an update of the manifest must not leave it open.
  provider.set("MAIL_KEY", NEW);
  assert.equal((await rotator.settle(context, plan, "apr_owner")).status, "rotated");
});
