import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FIXTURE_SCOPES, proposeFixturePatch, type Feature } from "../src/index.ts";
import { buildFixture, draftFixturePlan, type FixtureRequest } from "../src/workflow.ts";
import type { PlanningContext } from "../../plan/src/index.ts";

const sourceRevision = "7".repeat(40);
const requestFor = (feature: Feature): FixtureRequest => ({
  feature,
  sourceRevision,
  maxAttempts: 2,
  wallMs: 20000,
});
const contextFor = (feature: Feature): PlanningContext => ({
  currentBase: sourceRevision,
  issues: [],
  activePaths: [],
  revisions: {
    "GeneratedArt/model": sourceRevision,
    "GeneratedArt/website": "2".repeat(40),
    "GeneratedArt/platform": "3".repeat(40),
  },
  owners: new Map(FIXTURE_SCOPES[feature].map((path) => [path, "fixture-owner"])),
});
const approve = (request: FixtureRequest, context: PlanningContext) => {
  const plan = draftFixturePlan(request, context);
  assert.equal(plan.status, "draft");
  return {
    draft: plan.draft,
    reviewer: "fixture-operator",
    writer: "fixture-implementer",
    approved: true,
  };
};

for (const feature of ["preview-field", "queue-recovery", "render-framing"] as const) {
  test("supervised Git fixture workflow stages " + feature + " without promotion", async (t) => {
    const scratch = mkdtempSync(join(tmpdir(), "supervised-demo-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const request = requestFor(feature);
    const context = contextFor(feature);
    const result = await buildFixture(request, () => context, {
      scratch,
      approval: approve(request, context),
      ...(feature === "preview-field"
        ? {
            proposals: (base: string) => {
              const good = proposeFixturePatch(base, feature);
              return [
                { ...good, changes: { "worker/routes.json": '{"preview":true,"retry":false}\n' } },
                good,
              ];
            },
          }
        : {}),
    });
    assert.equal(result.status, "ready-for-human-review");
    assert.equal(result.packet.evidenceClass, "synthetic");
    assert.equal(result.repair.status, "no-go");
    assert.equal(result.repair.reason, "independent-review-required");
    assert.equal(result.diagnosis.status, "diagnosed");
    assert.equal(result.diagnosis.kind, "regression");
    assert.equal(result.trees.base, result.trees.rollback);
    assert.notEqual(result.trees.base, result.trees.candidate);
    assert.equal(
      result.packet.runs.base.checks.find(({ id }) => id === "feature")?.verdict,
      "fail",
    );
    assert.equal(
      result.packet.runs.candidate.checks.find(({ id }) => id === "feature")?.verdict,
      "pass",
    );
    assert.equal(
      result.packet.runs.rollback.checks.find(({ id }) => id === "feature")?.verdict,
      "fail",
    );
    assert.equal(result.metrics.humanReviews, 0);
    assert.equal(result.metrics.repairAttempts, feature === "preview-field" ? 1 : 0);
    if (feature === "preview-field")
      assert.deepEqual(result.attempts[0]?.failedChecks, ["layer-agreement", "feature"]);
    assert.match(result.diff, /diff --git/u);
    assert.ok(result.coordinatorRecords.every(({ schema }) => schema !== "Decision"));
    assert.deepEqual(readdirSync(scratch), []);
  });
}

test("invalid plans and stale budgets never allocate a writer worktree", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "supervised-denial-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const request = requestFor("render-framing");
  const context = contextFor(request.feature);
  const approval = approve(request, context);
  for (const result of [
    await buildFixture({ ...request, maxAttempts: 3 }, () => context, { scratch, approval }),
    await buildFixture(request, () => ({ ...context, activePaths: ["renderer/"] }), {
      scratch,
      approval,
    }),
    await buildFixture(request, () => context, {
      scratch,
      approval: { ...approval, reviewer: approval.writer },
    }),
    await buildFixture(request, () => context, { scratch, approval, signal: AbortSignal.abort() }),
  ])
    assert.equal(result.status, "blocked");
  assert.deepEqual(readdirSync(scratch), []);
});
