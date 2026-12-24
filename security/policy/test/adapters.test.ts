import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorizeActions,
  authorizeModels,
  MemoryBoundNonces,
  ReceiptLog,
  type ActionFacts,
  type ActionQuery,
  type ModelQuery,
  type TrustedContext,
} from "../src/index.ts";
import { approve, context, D, loaded, NOW, ownerKeys } from "./helpers.ts";

const writer = "typescript-engineer-agent";
const reviewer = "security-reviewer-agent";
const role = { [writer]: "writer", [reviewer]: "verifier" } as Record<string, string>;

function query(over: Partial<ActionQuery> = {}, id = writer): ActionQuery {
  return {
    action: "task.lease",
    resource: "task:tsk_a",
    principal: { id, role: role[id] ?? "owner" },
    project: "generatedart-model",
    classification: "internal",
    task: { id: "tsk_a", purpose: "engineering" },
    policyVersion: loaded.policy.version,
    leaseEpoch: null,
    target: null,
    ...over,
  };
}
function setup(over: Partial<ActionFacts> = {}, ctx: Partial<TrustedContext> = {}) {
  const log = new ReceiptLog(loaded);
  const facts = (q: ActionQuery): ActionFacts => ({
    context: {
      ...context(q.principal.id.replace(/-agent$/, "")),
      subject: q.principal.id,
      subjectAuthor: writer,
      ...ctx,
    },
    evidenceResolved: true,
    decisionDigest: D("d"),
    ...over,
  });
  const authorize = authorizeActions({ loaded, log, nonces: new MemoryBoundNonces(), facts });
  return { log, ask: (q: ActionQuery) => authorize(q), facts };
}
const answer = (q: ActionQuery, ...rest: Parameters<typeof setup>) => {
  const { allow, reason } = setup(...rest).ask(q);
  assert.equal(allow, reason === "allowed");
  assert.match(reason, /^[a-z][a-z0-9_]{0,63}$/, "the orchestrator repeats only such codes");
  return reason;
};

test("the orchestrator gets a lease for open scopes and writes inside its lease only", () => {
  assert.equal(answer(query()), "allowed");
  const write = (path: string, leaseEpoch: number | null = null) =>
    query({ action: "repo.write", resource: `path:${path}`, leaseEpoch });
  for (const path of ["packages/memory/src/", "packages/memory/test/a/", "bench/x/src/a.ts"])
    assert.equal(answer(write(path)), "allowed", path);
  for (const path of [
    ...["packages/", "packages/memory/", "packages/memory", "security/policy/src/"],
    ...["packages/runner/src/", "packages/Runner/src/", ".github/workflows/", "docs/a.md"],
    ...["packages/memory/src/.github/", "packages/memory/src/eslint.config.ts"],
    ...["packages/orche\u017ftrator/src/a.ts", "packages/memory/src/SKILL.md"],
  ])
    assert.equal(answer(write(path)), "protected_path", path);

  for (const path of ["../x/", "/", "packages/memory/src/../../x.ts"])
    assert.equal(answer(write(path)), "path_invalid", path);
  const late = { ...write("bench/x/src/a.ts"), target: D("a") };
  assert.equal(answer(late), "lease_stale", "a patch without a lease");

  const lease = { project: "generatedart-model", paths: ["packages/memory/src"], epoch: 4 };
  const held = { lease: { ...lease, expiresAt: NOW + 1000 }, currentLeaseEpoch: 4 };
  const file = "packages/memory/src/a.ts";
  assert.equal(answer(write(file, 4), {}, held), "allowed");
  assert.equal(answer(query({ leaseEpoch: 4 }), {}, held), "allowed", "renewal");
  assert.equal(answer(query({ leaseEpoch: 3 }), {}, held), "lease_stale");
  assert.equal(answer(query({ leaseEpoch: 4 }), {}, { ...held, halted: true }), "halted");
  for (const other of [
    { ...held, currentLeaseEpoch: 5 },
    { ...held, lease: { ...held.lease, expiresAt: NOW } },
    { ...held, lease: { ...held.lease, project: "generatedart-website" } },
  ])
    assert.equal(answer(query({ leaseEpoch: 4 }), {}, other), "lease_stale");
  assert.equal(answer(write(file, 3), {}, held), "lease_stale");
  assert.equal(answer(write(file, 4), {}, {}), "lease_stale");
  assert.equal(answer(write(file, 4), {}, { ...held, currentLeaseEpoch: 5 }), "lease_stale");
  assert.equal(answer(write("bench/x/src/a.ts", 4), {}, held), "path_outside_lease");
  const expired = { ...held, lease: { ...lease, expiresAt: NOW } };
  assert.equal(answer(write(file, 4), {}, expired), "lease_stale");
});

test("a question that differs from what the host knows is refused", () => {
  assert.equal(answer(query({ principal: { id: "x", role: "writer" } }), {}, { subject: "y" }), "unknown_profile"); // prettier-ignore
  const other = { principal: { id: "someone", role: "writer" } };
  const known = { profile: "typescript-engineer", subject: writer };
  assert.equal(answer(query(other), {}, known), "principal_mismatch");
  assert.equal(answer(query({ principal: { id: writer, role: "owner" } })), "role_mismatch");
  assert.equal(answer(query({ project: "generatedart-website" })), "cross_project");
  assert.equal(answer(query({ policyVersion: "2020-01-01.1" })), "policy_version");
  assert.equal(answer(query({ classification: "public" })), "classification");
  assert.equal(answer(query(), {}, { halted: true }), "halted");
  assert.equal(answer(query(), {}, { instructionOrigin: "repository" }), "injected_instruction");
  assert.equal(answer(query({ resource: "file:a" })), "unknown_resource");
  assert.equal(answer(query({ action: "repo.push" })), "unknown_action");
  assert.equal(answer(query({ action: "constructor" })), "unknown_action");
  assert.equal(answer(query({ action: "repo.write" })), "unknown_action");
});

test("a review needs another author, a target and resolved evidence", () => {
  const review = query({ action: "repo.review", target: D("a") }, reviewer);
  assert.equal(answer(review), "allowed");
  assert.equal(answer(review, {}, { subjectAuthor: reviewer }), "self_review");
  assert.equal(answer(review, { evidenceResolved: false }), "evidence_unresolved");
  assert.equal(answer({ ...review, target: null }), "target_missing");
  assert.equal(answer(query({ action: "repo.review", target: D("a") })), "not_granted");
});

test("one signed approval serves one promotion, however often it is asked about", () => {
  const promote = query({ action: "repo.promote", target: D("a") }, "programme-owner");
  const ctx: Partial<TrustedContext> = {
    observedDigest: D("a"),
    approval: approve(),
    approvalKeys: ownerKeys,
    revokedApprovals: new Set(),
    review: { reviewer, digest: D("a"), verdict: "approved" },
  };
  const { ask, facts, log } = setup({}, ctx);
  for (const resource of ["task:tsk_a", "path:packages/memory/src/a.ts", "task:tsk_a"])
    assert.deepEqual(ask({ ...promote, resource }), { allow: true, reason: "allowed" });
  assert.equal(log.receipts.length, 3);
  assert.equal(ask({ ...promote, resource: "gate:rights" }).reason, "unknown_resource");
  assert.equal(ask({ ...promote, resource: "path:../../etc/passwd" }).reason, "path_invalid");

  const nonces = new MemoryBoundNonces();
  const first = authorizeActions({ loaded, nonces, facts });
  const second = authorizeActions({
    loaded,
    nonces,
    facts: (q) => ({ ...facts(q), decisionDigest: D("e") }),
  });
  assert.equal(first(promote).allow, true);
  assert.equal(second(promote).reason, "approval_replayed");
  assert.equal(first({ ...promote, task: { id: "tsk_b", purpose: "x" } }).allow, false);
  assert.equal(first(promote).allow, true);
  const undated = setup({}, ctx);
  const bare = authorizeActions({
    loaded,
    nonces,
    facts: (q) => ({ context: undated.facts(q).context, evidenceResolved: true }),
  });
  assert.equal(bare(promote).reason, "approval_replayed", "no decision record to bind to");
  assert.equal(answer(promote, {}, { ...ctx, approval: undefined }), "approval_missing");
  assert.equal(answer({ ...promote, target: D("b") }, {}, ctx), "review_missing");
});

test("gates and adopted commits need a signed approval of their digest", () => {
  for (const [action, resource] of [
    ["gate.decide", "gate:rights"],
    ["branch.adopt", `branch:${"a".repeat(40)}`],
  ] as const) {
    const q = query({ action, resource, target: D("a"), task: null }, "programme-owner");
    const signed = {
      observedDigest: D("a"),
      approval: approve({ tool: action }),
      approvalKeys: ownerKeys,
      revokedApprovals: new Set<string>(),
    };
    assert.equal(answer(q, {}, signed), "allowed");
    assert.equal(answer(q), "approval_missing");
    assert.equal(answer({ ...q, resource: "path:packages/memory/src/a.ts" }), "unknown_resource");
    const twice = setup({}, signed);
    assert.equal(twice.ask(q).allow, true);
    assert.equal(twice.ask({ ...q, resource: `${resource}x` }).reason, "approval_replayed");
    assert.equal(answer(q, {}, { ...signed, approval: approve() }), "approval_wrong_subject");
    assert.equal(answer({ ...q, principal: { id: writer, role: "writer" } }), "not_granted");
  }
});

test("the gateway gets answers for one task's principal, project and purpose", () => {
  const log = new ReceiptLog(loaded);
  const ctx = context("typescript-engineer", { subject: writer });
  const port = (over: Partial<TrustedContext> = {}) =>
    authorizeModels({ loaded, log, purpose: "engineering", context: () => ({ ...ctx, ...over }) });
  const base: ModelQuery = {
    operation: "model.invoke",
    resource: "model:local-coder",
    principal: { id: writer, role: "writer" },
    project: "generatedart-model",
    classification: "internal",
    purpose: "engineering",
  };
  const reason = (q: Partial<ModelQuery>, over?: Partial<TrustedContext>) => {
    const r = port(over)({ ...base, ...q });
    assert.equal(r.allow, r.reason === "allowed");
    assert.equal(r.policyVersion, loaded.policy.version);
    return r.reason;
  };
  assert.equal(reason({}), "allowed");
  assert.equal(reason({ operation: "model.invoke_hosted" }), "forbidden_operation");
  assert.equal(reason({ purpose: "other" }), "purpose_mismatch");
  assert.equal(reason({ principal: { id: reviewer, role: "verifier" } }), "principal_mismatch");
  assert.equal(reason({ project: "generatedart-website" }), "cross_project");
  assert.equal(reason({ classification: "private" }), "classification");
  assert.equal(reason({}, { halted: true }), "halted");
  assert.equal(reason({}, { usage: { requests: 1e9, bytes: 0, wallMs: 0 } }), "budget_exhausted");
  assert.equal(reason({ operation: "tool.propose", resource: "tool:repo.write" }), "allowed");
  for (const tool of ["review.submit", "patch.promote", "shell", "constructor"])
    assert.equal(reason({ operation: "tool.propose", resource: `tool:${tool}` }), "not_granted");
  const named = authorizeModels({
    loaded,
    purpose: "engineering",
    context: () => ctx,
    tools: { read_file: "repo.read", approve: "approval.record" },
  });
  const propose = (name: string) =>
    named({ ...base, operation: "tool.propose", resource: `tool:${name}` }).allow;
  assert.deepEqual(["read_file", "approve", "toString"].map(propose), [true, false, false]);
  assert.equal(reason({ operation: "tool.propose" }), "unknown_resource");
  assert.equal(reason({ operation: "runtime.halt" }), "unknown_resource");
  const worker = { subject: "engineering-runner-agent", profile: "engineering-runner" };
  const principal = { id: worker.subject, role: "runner" };
  assert.equal(reason({ principal }, worker), "not_granted");
  const broken = authorizeModels({
    loaded,
    purpose: "engineering",
    context: () => {
      throw new Error("synthetic");
    },
  });
  assert.deepEqual([broken(base).allow, broken(base).reason], [false, "policy_error"]);
});
