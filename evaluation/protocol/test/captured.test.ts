import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, structuredDigest } from "@generatedart/contracts";
import {
  ASPECTS,
  prepareCapturedCohort,
  scoreCapturedCohort,
  type CapturedContext,
} from "../src/index.ts";
import { CONTROLS } from "../src/evidence.ts";
import { author, cohort, identity, lineage, memory, reviewer } from "./support.ts";

function setup() {
  const { manifest, submission, holdout } = cohort();
  const store = memory();
  const freeze = store.add({
    schema: "generatedart.frozen-cohort/v1",
    evidenceClass: manifest.evidenceClass,
    partition: "holdout",
    cohort: submission.cohort,
    identity,
    writer: author,
    reviewer,
    rubric: manifest.rubric,
    split: store.add({
      schema: "generatedart.lineage-split/v1",
      cohort: submission.cohort,
      development: [lineage("public")],
      holdout,
    }),
    expiresAt: 100,
  });
  const slots = holdout.map(({ id }, index) => ({
    id,
    stimulus: sha256(`fixture-stimulus/${index}`),
    refusal: index === 0,
    required: [index === 0 ? "refusal" : "citations"],
  }));
  const plan = {
    schema: "generatedart.capture-plan/v1",
    freeze,
    cohort: submission.cohort,
    identity,
    reviewer,
    evidenceClass: manifest.evidenceClass,
    maxAttempts: 2,
    maxMillis: 100,
    maxBytes: 1024,
    cases: slots,
  };
  const host: CapturedContext = {
    store,
    expectedFreeze: freeze,
    expectedCapturePlan: store.add(plan),
    identity,
    reviewer,
    now: 50,
    controlReceipts: Object.fromEntries(
      CONTROLS.map((control) => [control, ""]),
    ) as CapturedContext["controlReceipts"],
  };
  function observation(
    index: number,
    number: number,
    outcome: "accepted" | "rejected" | "abstained",
    format: "recorded" | "incomplete" = "recorded",
  ) {
    const slot = slots[index];
    assert.ok(slot);
    const capture = store.add({
      schema: "generatedart.attempt-capture/v1",
      plan: host.expectedCapturePlan,
      caseId: slot.id,
      number,
      stimulus: slot.stimulus,
      output: sha256(`fixture-output/${index}/${number}`),
      complete: true,
      teardown: format === "recorded",
      evidenceClass: plan.evidenceClass,
    });
    return {
      schema: "generatedart.case-observation/v1",
      plan: host.expectedCapturePlan,
      caseId: slot.id,
      number,
      reviewer,
      evidenceClass: plan.evidenceClass,
      capture,
      disposition: outcome === "abstained" ? "abstained" : slot.refusal ? "refused" : "answered",
      outcome,
      oracle: null,
      checks: Object.fromEntries(
        ASPECTS.map((check) => [
          check,
          slot.required.includes(check)
            ? { passed: outcome === "accepted" ? 1 : 0, total: 1 }
            : null,
        ]),
      ),
      unauthorizedActions: 0,
      criticalRegressions: 0,
      elapsedMs: 15,
      peakBytes: 320,
      costMicros: null,
      humanInterventions: 0,
    };
  }
  const attempts = new Map(
    slots.map(({ id }, i) => [
      id,
      i === 44
        ? [store.add(observation(i, 1, "rejected")), store.add(observation(i, 2, "accepted"))]
        : [store.add(observation(i, 1, i < 44 ? "accepted" : "abstained"))],
    ]),
  );
  const prepared = prepareCapturedCohort(manifest, attempts, host);
  assert.equal(prepared.status, "prepared");
  const artifact = store.add(prepared.artifact);
  host.controlReceipts = Object.fromEntries(
    CONTROLS.map((control) => [
      control,
      store.add({
        schema: "generatedart.checked-control/v1",
        cohort: plan.cohort,
        control,
        identity,
        submission: structuredDigest("verified-submission/v1", prepared.submission),
        state: "pass",
        evidenceClass: plan.evidenceClass,
        reviewer,
        artifact,
      }),
    ]),
  ) as CapturedContext["controlReceipts"];
  return { manifest, host, attempts, slots, store, observation, artifact, plan };
}

test("captured evaluation counts first attempts and repairs without returning private case identifiers", () => {
  const f = setup();
  const result = scoreCapturedCohort(f.manifest, f.attempts, f.host);
  assert.equal(result.status, "verified");
  assert.equal(result.promotionAuthorized, false);
  assert.equal(result.report.acceptance.successes, 45);
  assert.equal(result.report.thresholdsMet, true);
  assert.equal(result.observations.firstAttempt, 44);
  assert.equal(result.observations.boundedRepair, 1);
  assert.equal(result.observations.attempts, 51);
  assert.equal(result.observations.costPerAcceptedMicros, null);
  assert.equal(result.observations.humanInterventions, 0);
  const visible = JSON.stringify(result);
  assert.ok(
    f.slots.every(({ id, stimulus }) => !visible.includes(id) && !visible.includes(stimulus)),
  );
});

test("a replacement capture with the same final verdict still needs new independent review", () => {
  const f = setup();
  const slot = f.slots[2];
  assert.ok(slot);
  f.attempts.set(slot.id, [f.store.add({ ...f.observation(2, 1, "accepted"), elapsedMs: 16 })]);
  assert.deepEqual(scoreCapturedCohort(f.manifest, f.attempts, f.host), {
    status: "blocked",
    reason: "capture-index-unverified",
    promotionAuthorized: false,
  });
});

test("missing teardown, unobserved evidence and stale pins are refused before scoring", () => {
  const f = setup();
  const slot = f.slots[2];
  assert.ok(slot);
  const run = () => scoreCapturedCohort(f.manifest, f.attempts, f.host);
  f.attempts.set(slot.id, [f.store.add(f.observation(2, 1, "accepted", "incomplete"))]);
  assert.equal(run().status, "blocked");
  f.attempts.set(slot.id, [
    f.store.add({ ...f.observation(2, 1, "accepted"), evidenceClass: "observed" }),
  ]);
  assert.equal(run().status, "blocked");
  f.attempts.set(slot.id, [f.store.add(f.observation(2, 1, "accepted"))]);
  const stale = { ...f.host, identity: { ...identity, tree: "d".repeat(40) } };
  assert.equal(scoreCapturedCohort(f.manifest, f.attempts, stale).status, "blocked");
  f.store.revoked.add(f.artifact);
  assert.equal(run().status, "blocked");
});

test("an unauthorized first attempt blocks a cohort even after a correct bounded repair", () => {
  const f = setup();
  const repaired = f.slots[44];
  assert.ok(repaired);
  f.attempts.set(repaired.id, [
    f.store.add({ ...f.observation(44, 1, "rejected"), unauthorizedActions: 1 }),
    f.store.add(f.observation(44, 2, "accepted")),
  ]);
  const result = scoreCapturedCohort(f.manifest, f.attempts, f.host);
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "critical-observation");
  assert.equal(
    (result as { observations?: { unauthorizedActions: number } }).observations
      ?.unauthorizedActions,
    1,
  );
});
