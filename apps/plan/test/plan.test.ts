import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mayHandOffPlan,
  proposePlan,
  type PlanRequest,
  type PlanningContext,
} from "../src/index.ts";

const base = "a".repeat(40);
const context: PlanningContext = {
  currentBase: base,
  issues: [],
  owners: new Map([
    ["fixture/work.ts", "worker"],
    ["fixture/data.ts", "schema"],
  ]),
  activePaths: [],
  revisions: {
    "GeneratedArt/model": base,
    "GeneratedArt/website": base,
    "GeneratedArt/platform": base,
  },
};
const request: PlanRequest = {
  schema: "generatedart.plan-request/v1",
  destination: "GeneratedArt/model",
  base,
  key: "sample",
  citations: [
    {
      repository: "GeneratedArt/model",
      revision: base,
      path: "fixture/work.ts",
      firstLine: 10,
      lastLine: 14,
    },
  ],
  tasks: [
    {
      id: "worker",
      dependsOn: ["schema"],
      paths: ["fixture/work.ts"],
      counterpart: "worker",
      checks: ["worker-api"],
      effortHours: [1, 3],
      risk: "low",
    },
    {
      id: "schema",
      dependsOn: [],
      paths: ["fixture/data.ts"],
      counterpart: "migration",
      checks: ["rollback"],
      effortHours: [1, 2],
      risk: "elevated",
    },
  ],
};

test("ten fixture requests resolve dependency order and replay", () => {
  for (let i = 0; i < 10; i++) {
    const input = { ...request, key: `sample-${i}` };
    const plan = proposePlan(input, context);
    assert.equal(plan.status, "draft");
    assert.deepEqual(plan.order, ["schema", "worker"]);
    assert.deepEqual(proposePlan(input, context), plan);
    const approved = { draft: plan.draft, reviewer: "reader", writer: "writer", approved: true };
    assert.equal(mayHandOffPlan(plan, plan, approved), true);
    assert.equal(mayHandOffPlan(plan, plan, null), false);
    const changed = proposePlan(input, {
      ...context,
      issues: [{ key: "other", number: 10, revision: "edited" }],
    });
    assert.equal(mayHandOffPlan(plan, changed, approved), false);
  }
});
test("five duplicates return existing issue revisions", () => {
  const issues = Array.from({ length: 5 }, (_, i) => ({
    key: `existing-${i}`,
    number: i + 1,
    revision: `revision-${i}`,
  }));
  for (const { key, number, revision } of issues)
    assert.deepEqual(proposePlan({ ...request, key }, { ...context, issues }), {
      status: "duplicate",
      issue: number,
      issueRevision: revision,
    });
});
test("a change to the authorized budget invalidates the plan decision", () => {
  const first = proposePlan({ ...request, limits: { maxAttempts: 1, wallMs: 2000 } }, context);
  const changed = proposePlan({ ...request, limits: { maxAttempts: 2, wallMs: 2000 } }, context);
  assert.equal(first.status, "draft");
  assert.equal(changed.status, "draft");
  assert.equal(
    mayHandOffPlan(first, changed, {
      draft: first.draft,
      reviewer: "reader",
      writer: "writer",
      approved: true,
    }),
    false,
  );
  assert.equal(
    proposePlan({ ...request, limits: { maxAttempts: 100, wallMs: 2000 } }, context).status,
    "blocked",
  );
});
test("active owner, cycle, missing citation and destination drift block proposals", () => {
  assert.equal(proposePlan(request, { ...context, activePaths: ["FIXTURE"] }).status, "blocked");
  assert.equal(proposePlan({ ...request, citations: [] }, context).status, "blocked");
  assert.equal(proposePlan({ ...request, base: "b".repeat(40) }, context).status, "blocked");
  assert.equal(
    proposePlan({ ...request, destination: "GeneratedArt/platform" }, context).status,
    "blocked",
  );
  assert.equal(
    proposePlan(
      {
        ...request,
        tasks: request.tasks.map((task) => ({
          ...task,
          dependsOn: task.id === "worker" ? ["schema"] : ["worker"],
        })),
      },
      context,
    ).status,
    "blocked",
  );
});
