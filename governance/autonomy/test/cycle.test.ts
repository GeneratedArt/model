import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { proposeFixturePatch } from "../../../apps/feature-builder/src/index.ts";
import {
  parseJsonl,
  sealRecord,
  sha256,
  structuredDigest,
  type Receipt,
  type SourceRef,
} from "../../../packages/contracts/src/index.ts";
import {
  LEARNING_MEDIA_TYPE,
  learningBytes,
  Memory,
  searchLearning,
  submitLearning,
  type LearningMetadata,
} from "../../../packages/memory/src/index.ts";
import { CycleLedger, LearningCycle, type CycleGrant } from "../src/index.ts";

const head = "1".repeat(40);
const now = "2026-02-01T00:00:00.000Z";
const earlier = "2026-01-15T00:00:00.000Z";
const expires = "2026-03-01T00:00:00.000Z";
const sample = parseJsonl(
  readFileSync(new URL("../../../packages/contracts/fixtures/valid/golden.jsonl", import.meta.url)),
);
const sourceSample = sample.find((record): record is SourceRef => record.schema === "SourceRef")!;
const receiptSample = sample.find((record): record is Receipt => record.schema === "Receipt")!;
const subject = { ...receiptSample.subject, repository: "GeneratedArt/model", revision: head };
const { digest: _, ...receiptDraft } = receiptSample;
const observation = (index = 0) =>
  sealRecord<"Receipt">({
    ...receiptDraft,
    id: `rcp_cycle-${index}`,
    subject,
    task: null,
    outcome: "fail",
    reasonCode: "check_failed",
    patchDigest: null,
    checks: [{ id: "feature", required: true, outcome: "fail" }],
    provenance: { ...receiptDraft.provenance, evidenceClass: "synthetic" },
  });
const grant = (over: Partial<CycleGrant> = {}): CycleGrant => ({
  schema: "generatedart.learning-cycle/v1",
  approval: sha256("grant-1"),
  identity: { head, generation: 1, model: sha256("model"), policy: sha256("policy") },
  stage: 3,
  expiresAt: 500,
  features: ["preview-field"],
  maxInFlight: 1,
  maxAttempts: 4,
  stopAfterFailures: 2,
  recoveryOf: null,
  ...over,
});
const host = (ledger: CycleLedger) => ({
  ledger,
  now: () => 10,
  current: () => true,
  observed: () => true,
  retrieve: () => [],
});

test("runs a bounded improvement and retains only a separately admitted synthetic lesson", async () => {
  const ledger = new CycleLedger(":memory:");
  const exact = new Set<string>();
  const memory = new Memory(":memory:", {
    project: receiptSample.project,
    admitters: new Set(["reviewer"]),
    authority: ({ digest }) => exact.has(digest),
    grants: { permits: ({ purpose }) => purpose === "engineering" },
  });
  const artifacts = new Map<string, Uint8Array>();
  try {
    const newSource = (id: string, bytes: Uint8Array, mediaType: string) => {
      const { digest: _, ...draft } = sourceSample;
      const content = { digest: sha256(bytes), byteLength: bytes.byteLength, mediaType };
      const ref = sealRecord<"SourceRef">({
        ...draft,
        id,
        project: receiptSample.project,
        content,
      });
      artifacts.set(content.digest, bytes);
      exact.add(ref.digest);
      return ref;
    };
    const retain = (id: string, text: string, metadata: LearningMetadata, source: SourceRef) => {
      const note = newSource(`src_${id}-metadata`, learningBytes(metadata), LEARNING_MEDIA_TYPE);
      const refs = [note, source];
      const proposal = sealRecord<"Claim">({
        schema: "Claim",
        schemaVersion: 1,
        id: `clm_${id}`,
        project: receiptSample.project,
        classification: source.classification,
        policyVersion: source.policyVersion,
        createdAt: earlier,
        provenance: {
          producer: "fixture-writer",
          method: "deterministic",
          evidenceClass: "synthetic",
          derivedFrom: [],
        },
        subject,
        statement: text,
        kind: "fact",
        basis: "exercised",
        status: "received",
        confidence: "high",
        evidence: refs.map(({ id, digest }) => ({ sourceId: id, sourceDigest: digest })),
        supersedes: [],
        expiresAt: expires,
      });
      assert.equal(
        submitLearning(
          memory,
          { claim: proposal, topic: id, sources: refs, participants: [], repair: null },
          metadata,
          now,
        ).state,
        "pending",
      );
      const approval = sealRecord<"Decision">({
        schema: "Decision",
        schemaVersion: 1,
        id: `dec_${id}`,
        project: proposal.project,
        classification: proposal.classification,
        policyVersion: proposal.policyVersion,
        createdAt: now,
        provenance: { ...proposal.provenance, producer: "reviewer", method: "human" },
        subject,
        kind: "admission",
        verdict: "approve",
        target: { digest: proposal.digest, authoredBy: "fixture-writer" },
        decidedBy: { id: "reviewer", role: "verifier" },
        reasons: ["evidence_checked"],
        evidence: refs.map(({ id, digest }) => ({ id, digest })),
        expiresAt: expires,
      });
      return { proposal, approval };
    };
    const use = { at: now, purpose: "engineering" };
    const detect = observation();
    const problem = newSource(
      "src_preview-observation",
      Buffer.from(JSON.stringify(detect)),
      "application/json",
    );
    const plan = grant();
    const context: LearningMetadata = {
      schema: "generatedart.learning/v1",
      category: "evaluation-failure",
      purpose: use.purpose,
      modelRevision: null,
      runtimeRevision: sha256("platform fixture runtime"),
    };
    const known = retain(
      "initial-observation",
      "The preview fixture lacks the requested field.",
      context,
      problem,
    );
    exact.add(known.approval.digest);
    assert.equal(memory.decide(known.approval, now).applied, true);
    memory.publish(now);
    const retrieve = () =>
      searchLearning(memory, "preview", use, (digest) => artifacts.get(digest) ?? null);
    const cycle = new LearningCycle(plan, {
      ...host(ledger),
      observed: ({ digest }) => digest === detect.digest,
      retrieve: () => retrieve().map(({ claim }) => claim.digest),
    });
    const review = await cycle.evaluate(detect, proposeFixturePatch(head, "preview-field"));
    assert.equal(review.state, "awaiting-review");
    assert.equal(review.evidenceClass, "synthetic");
    assert.deepEqual(review.lessons, [known.proposal.digest]);
    assert.equal(
      review.packet.runs.base.checks.find(({ id }) => id === "feature")?.verdict,
      "fail",
    );
    assert.equal(
      review.packet.runs.candidate.checks.find(({ id }) => id === "feature")?.verdict,
      "pass",
    );
    assert.equal(review.packet.runs.rollback.tree, review.packet.runs.base.tree);
    const checked = newSource(
      "src_fixture-review",
      Buffer.from(JSON.stringify(review.packet)),
      "application/json",
    );
    const learned = retain(
      "preview-recovery",
      "The preview fixture passed after the bounded repair and rollback was verified.",
      { ...context, category: "recovery-procedure" },
      checked,
    );
    assert.equal(memory.decide(learned.approval, now).applied, false);
    assert.deepEqual(
      retrieve().map(({ claim }) => claim.id),
      [known.proposal.id],
    );
    exact.add(learned.approval.digest);
    assert.equal(memory.decide(learned.approval, now).applied, true);
    memory.publish(now);
    assert.ok(retrieve().some(({ claim }) => claim.digest === learned.proposal.digest));
  } finally {
    memory.close();
    ledger.close();
  }
});

test("bounds retries, freezes on repeated failures and consumes supervised recovery once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gart-learning-cycle-"));
  const path = join(dir, "cycles.db");
  const ledger = new CycleLedger(path);
  try {
    const first = grant();
    const cycle = new LearningCycle(first, host(ledger));
    const before = cycle.checkpoint();
    const candidate = proposeFixturePatch(head, "preview-field");
    const wrong = {
      ...candidate,
      changes: { "worker/routes.json": '{"preview":true,"retry":false}\n' },
    };
    assert.equal((await cycle.evaluate(observation(), wrong)).state, "evaluation-failed");
    assert.deepEqual(await cycle.evaluate(observation(), wrong), {
      state: "blocked",
      reason: "replayed",
    });
    assert.deepEqual(await cycle.evaluate(observation(1), wrong), {
      state: "blocked",
      reason: "repeated-failure",
    });
    assert.throws(() => new LearningCycle(first, host(ledger)), /already used/);
    const checkpoint = cycle.checkpoint();
    assert.deepEqual(ledger.latest(checkpoint.grant), checkpoint);
    assert.throws(() => ledger.persist(before), /stale/);
    const second = grant({ approval: sha256("new approval"), recoveryOf: checkpoint.digest });
    assert.throws(
      () =>
        new LearningCycle({ ...second, maxAttempts: 5 }, host(ledger), {
          trustedDigest: checkpoint.digest,
          checkpoint,
        }),
      /trusted/,
    );
    assert.throws(
      () =>
        new LearningCycle(second, host(ledger), {
          trustedDigest: checkpoint.digest,
          checkpoint: { ...checkpoint, attempts: 0 },
        }),
      /trusted/,
    );
    const reopened = new CycleLedger(path);
    try {
      const fresh = new LearningCycle(second, host(reopened), {
        trustedDigest: checkpoint.digest,
        checkpoint,
      });
      assert.deepEqual(await fresh.evaluate(observation(), wrong), {
        state: "blocked",
        reason: "replayed",
      });
      assert.equal((await fresh.evaluate(observation(2), candidate)).state, "awaiting-review");
      const duplicate = { ...second, approval: sha256("duplicate recovery") };
      assert.throws(
        () =>
          new LearningCycle(duplicate, host(ledger), {
            trustedDigest: checkpoint.digest,
            checkpoint,
          }),
        /already used/,
      );
    } finally {
      reopened.close();
    }
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revokes 100 in-flight fixture tasks and refuses policy or evaluator edits", async (t) => {
  const ledger = new CycleLedger(":memory:");
  try {
    const plan = grant({ maxInFlight: 100, maxAttempts: 100 });
    let active = true;
    const calls: ConstructorParameters<typeof LearningCycle>[1] = {
      ...host(ledger),
      current: (digest) => active && digest === structuredDigest("learning-cycle-grant/v1", plan),
    };
    const cycle = new LearningCycle(plan, calls);
    const proposal = proposeFixturePatch(head, "preview-field");
    const pending = Array.from({ length: 100 }, (_, index) =>
      cycle.evaluate(observation(index), proposal),
    );
    assert.equal(cycle.checkpoint().inFlight, 100);
    assert.deepEqual(await cycle.evaluate(observation(100), proposal), {
      state: "blocked",
      reason: "quota",
    });
    const started = performance.now();
    active = false;
    assert.equal(cycle.reconcile(), false);
    assert.ok((await Promise.all(pending)).every(({ state }) => state === "blocked"));
    t.diagnostic(
      `100 synthetic tasks settled after revocation in ${(performance.now() - started).toFixed(2)} ms`,
    );
    assert.equal(cycle.checkpoint().inFlight, 0);
    assert.equal(cycle.checkpoint().stopped, "stale-grant");
    const other = new LearningCycle(grant({ approval: sha256("another scope") }), host(ledger));
    assert.deepEqual(
      await other.evaluate(observation(), {
        ...proposal,
        changes: { "security/policy/policy.json": "{}" },
      }),
      { state: "blocked", reason: "scope-violation" },
    );
    assert.deepEqual(await other.evaluate(observation(1), proposal), {
      state: "blocked",
      reason: "scope-violation",
    });
  } finally {
    ledger.close();
  }
});
