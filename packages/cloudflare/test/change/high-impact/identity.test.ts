import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  type ApprovalBinding,
  ConnectorError,
  type ErrorCode,
  requestDigest,
} from "@generatedart/cloudflare";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import { PLAN_OPERATION } from "@generatedart/cloudflare/change/planner";
import {
  rotationApproval,
  SecretRotator,
  type RotationPlan,
  type SecretChannel,
} from "@generatedart/cloudflare/change/high-impact";
import { createIdentity } from "@generatedart/cloudflare/identity/policy";
import { at, grant, keys, maps, ref, Recorder, World } from "../../identity/grants/world.ts";

// Rotations on the real policy, approvals and activity log. Only the channel is a fixture.

const OPERATION = "workers.secrets.put";
const worker = ref();
const REMOVE = "workers.scripts.delete";
/** Stands for a plan of the planner, which is not part of this desk. */
const DELETION = sha256("deletion");
const NEW = "vlt_new1";
const OLD = "vlt_old1";
const code = (expected: ErrorCode) => (error: unknown) =>
  error instanceof ConnectorError && error.code === expected;

type Fault = "none" | "lost_before" | "lost_after" | "stops_before_signing" | "never_signs";

class Desk extends World {
  override readonly identity: World["identity"];
  readonly rotator: SecretRotator;
  /** What the Worker uses. */
  value: string | null = OLD;
  /** What the vault handed over last. */
  handed: string | null = OLD;
  canTell = true;
  /** Called with every question to policy, while the approval is used. */
  onCurrent: (digest: RotationPlan["digest"]) => unknown = () => null;
  /** Called after the Worker was looked at, before the answer is there. */
  onLook: () => unknown = () => null;
  fault: Fault = "none";
  refusal: string | null = null;

  constructor() {
    const http = new Recorder();
    super({ http });
    this.identity = createIdentity({
      ...{ path: ":memory:", http, clock: this.clock, manifest: MANIFEST },
      keys: [keys.issuer.trusted, keys.operator.trusted, keys.owner.trusted],
      localOperations: [PLAN_OPERATION],
      vault: { read: () => Promise.reject(new Error("not needed")) },
      planIsCurrent: async (context, digest) => {
        await this.onCurrent(digest);
        return digest === DELETION || this.rotator.planIsCurrent(context, digest);
      },
    });
    const { grants, policy, log } = this.identity;
    const put: SecretChannel["put"] = (context, call) => {
      if (this.fault === "stops_before_signing") return Promise.reject(new Error("stopped"));
      if (this.fault !== "never_signs") {
        const requestDigest = call.approval.binding.steps[0]?.requestDigest ?? null;
        const { descriptor } = MANIFEST.get(OPERATION);
        const targets = [call.worker];
        this.refusal = policy.signing({ context, descriptor, targets, requestDigest });
        if (this.refusal !== null) return Promise.resolve("refused");
      }
      this.handed = call.vaultRef;
      if (this.fault === "lost_before") return Promise.resolve("unknown");
      this.value = call.vaultRef;
      return Promise.resolve(this.fault === "lost_after" ? "unknown" : "stored");
    };
    this.rotator = new SecretRotator({
      secrets: [{ worker, alias: "mail-key", name: "MAIL_KEY" }],
      vault: {
        describe: (one) =>
          Promise.resolve({
            ...{ resource: worker, secretAlias: "mail-key", isUsable: true },
            ...{ isInUse: one === this.handed, keptUntil: at(30 * 86_400) },
          }),
      },
      channel: {
        ...{ live: false, put },
        names: () => Promise.resolve(this.value === null ? [] : ["MAIL_KEY"]),
        inUse: async () => {
          const seen = this.canTell ? this.value : null;
          await this.onLook();
          return seen;
        },
      },
      health: () => Promise.resolve("healthy"),
      ...{ authorizer: policy, approvals: policy, audit: log, clock: this.clock },
    });
    grants.loadMap(keys.issuer.seal("resource-map", maps.alpha));
    const allowedOperationIds = [PLAN_OPERATION.id, OPERATION, REMOVE];
    this.load(grant({ principalId: "ops-a", role: "operator", allowedOperationIds }));
  }

  /** Every request gets a new ID and half a minute. */
  #requests = 0;
  now = () => {
    const deadline = new Date(this.clock.now() + 30_000).toISOString();
    return this.ops({ requestId: `request-${(this.#requests += 1)}0`, deadline });
  };
  plan(vaultRef = NEW, previousRef: string | null = OLD) {
    return this.rotator.plan(this.now(), {
      ...{ worker, secretAlias: "mail-key", vaultRef, previousRef },
    });
  }
  allow(plan: RotationPlan, signer: "owner" | "operator" = "owner"): string {
    return this.sign(rotationApproval(plan, "").binding, signer);
  }
  sign(binding: ApprovalBinding, signer: "owner" | "operator"): string {
    const approvalRef = `apr_${randomBytes(16).toString("hex")}`;
    const approvedAt = new Date(this.clock.now()).toISOString();
    return this.identity.approvals.add(
      keys[signer].seal("change-approval", {
        ...{ schema: "change-approval/1", approvalRef, binding, approvedAt },
      }),
    );
  }
  later(seconds: number) {
    return this.clock.drive(
      new Promise<void>((done) => {
        this.clock.after(seconds * 1000, done);
      }),
    );
  }
  open = () => this.identity.log.open("alpha").length;
}

void test("the real log records a rotation, and it can be put back", async () => {
  const desk = new Desk();
  const plan = await desk.plan();
  const approval = desk.allow(plan);
  // Only a run that has just checked it makes a plan current.
  assert.equal(await desk.rotator.planIsCurrent(desk.now(), plan.digest), false);
  const context = desk.now();
  let others = 0;
  desk.onCurrent = async (digest) => {
    // Not even the same person in another request.
    others += 1;
    assert.equal(await desk.rotator.planIsCurrent(desk.now(), digest), false);
    assert.equal(await desk.rotator.planIsCurrent(context, digest), true);
  };
  assert.equal((await desk.rotator.run(context, plan, approval)).status, "rotated");
  assert.equal(others, 1);
  desk.onCurrent = () => null;
  assert.equal(desk.refusal, null);
  assert.equal(desk.open(), 0);
  assert.equal(await desk.rotator.planIsCurrent(context, plan.digest), false);
  const back = await desk.rotator.undo(desk.now(), plan);
  assert.equal((await desk.rotator.run(desk.now(), back, desk.allow(back))).status, "rotated");
  assert.equal(desk.value, OLD);
  assert.deepEqual(desk.identity.log.verify("alpha").problems, []);
});

void test("an unknown rotation blocks the next one until it is settled as it was", async () => {
  const desk = new Desk();
  desk.fault = "lost_after";
  const plan = await desk.plan();
  const twin = await desk.plan();
  const approval = desk.allow(plan);
  assert.equal((await desk.rotator.run(desk.now(), plan, approval)).status, "unknown");
  desk.fault = "none";
  const next = await desk.plan("vlt_new2", NEW);
  const nextApproval = desk.allow(next);
  await assert.rejects(desk.rotator.run(desk.now(), next, nextApproval), code("policy_denied"));

  desk.canTell = false;
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "unknown");
  assert.equal(desk.open(), 1);
  desk.canTell = true;
  // The approval of another plan does not fit.
  for (const other of [next, twin]) {
    await assert.rejects(
      desk.rotator.settle(desk.now(), other, approval),
      code("audit_unavailable"),
    );
  }
  assert.equal(desk.open(), 1);
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "rotated");
  assert.equal(desk.open(), 0);
  assert.equal((await desk.rotator.run(desk.now(), next, nextApproval)).status, "rotated");
  assert.deepEqual(desk.identity.log.verify("alpha").problems, []);
});

void test("a value that did not arrive is given up only when it cannot arrive any more", async () => {
  const desk = new Desk();
  desk.fault = "lost_before";
  const plan = await desk.plan();
  const approval = desk.allow(plan);
  assert.equal((await desk.rotator.run(desk.now(), plan, approval)).status, "unknown");
  await desk.later(3600);
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "unknown");
  assert.equal(desk.open(), 1);
  await desk.later(30);
  desk.canTell = false;
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "unknown");
  assert.equal(desk.open(), 1);
  desk.canTell = true;
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "refused");
  assert.equal(desk.open(), 0);
});

void test("a value that arrives while somebody looks is not given up", async () => {
  const desk = new Desk();
  desk.fault = "lost_before";
  const plan = await desk.plan();
  const approval = desk.allow(plan);
  assert.equal((await desk.rotator.run(desk.now(), plan, approval)).status, "unknown");
  await desk.later(3620);
  desk.onLook = async () => {
    desk.value = NEW;
    await desk.later(15);
  };
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "unknown");
  assert.equal(desk.open(), 1);
  desk.onLook = () => null;
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "rotated");
});

void test("a run that stopped before it signed is closed at once", async () => {
  const desk = new Desk();
  desk.fault = "stops_before_signing";
  const plan = await desk.plan();
  const approval = desk.allow(plan);
  assert.equal((await desk.rotator.run(desk.now(), plan, approval)).status, "unknown");
  assert.equal(desk.open(), 1);
  assert.equal((await desk.rotator.settle(desk.now(), plan, approval)).status, "refused");
  assert.equal(desk.open(), 0);

  // The first secret of a Worker: there is no old value that could be seen.
  const first = new Desk();
  first.value = null;
  first.fault = "stops_before_signing";
  const own = await first.plan(NEW, null);
  const ownApproval = first.allow(own);
  assert.equal((await first.rotator.run(first.now(), own, ownApproval)).status, "unknown");
  assert.equal((await first.rotator.settle(first.now(), own, ownApproval)).status, "refused");
});

void test("a channel that does not sign is never recorded as done or as unsent", async () => {
  const desk = new Desk();
  desk.fault = "never_signs";
  const plan = await desk.plan();
  const approval = desk.allow(plan);
  assert.equal((await desk.rotator.run(desk.now(), plan, approval)).status, "unknown");
  await assert.rejects(desk.rotator.settle(desk.now(), plan, approval), code("audit_unavailable"));
  assert.equal(desk.open(), 1);
});

void test("an operator's approval is not enough for a rotation or a deletion", async () => {
  const desk = new Desk();
  const plan = await desk.plan();
  const run = async (signer: "owner" | "operator") =>
    desk.rotator.run(desk.now(), plan, desk.allow(plan, signer));
  await assert.rejects(run("operator"), code("policy_denied"));
  assert.deepEqual([desk.value, desk.handed, desk.open()], [OLD, OLD, 0]);
  assert.equal((await run("owner")).status, "rotated");

  const removal = { operationId: REMOVE, target: worker, params: {}, files: [] };
  const binding: ApprovalBinding = {
    ...rotationApproval(await desk.plan(OLD, NEW), "").binding,
    ...{ planDigest: DELETION, risk: "DESTRUCTIVE" },
    steps: [
      {
        ...{ operationId: REMOVE, target: worker },
        requestDigest: requestDigest({ ...removal, body: {} }),
      },
    ],
  };
  const consume = (signer: "owner" | "operator") =>
    desk.identity.policy.consume(desk.now(), { approvalRef: desk.sign(binding, signer), binding });
  assert.equal((await consume("operator")).allowed, false);
  assert.equal((await consume("owner")).allowed, true);
});
