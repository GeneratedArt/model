import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFixturePatch, proposeFixturePatch } from "../src/index.ts";
const base = "1".repeat(40);

for (const feature of ["preview-field", "queue-recovery", "render-framing"] as const) {
  test(feature + " has repeatable red, green and reversed observations", async () => {
    const patch = proposeFixturePatch(base, feature);
    const result = await evaluateFixturePatch(patch, base);
    assert.deepEqual(result, await evaluateFixturePatch(patch, base));
    assert.equal(result.status, "evaluated");
    assert.equal(result.provider, "deterministic-fixture");
    assert.equal(result.packet.state, "ready");
    assert.equal(result.packet.evidenceClass, "synthetic");
    assert.equal(
      result.packet.runs.base.checks.find(({ id }) => id === "feature")?.verdict,
      "fail",
    );
    assert.equal(
      result.packet.runs.candidate.checks.find(({ id }) => id === "feature")?.verdict,
      "pass",
    );
    assert.equal(result.packet.runs.rollback.tree, result.packet.runs.base.tree);
    assert.match(result.diff, /@@ -1 \+1 @@/);
  });
}

test("patch gate refuses wrong base, no-op, evaluator edit, extra response field, and excess data", async () => {
  const proposal = proposeFixturePatch(base, "preview-field");
  for (const candidate of [
    { ...proposal, base: "2".repeat(40) },
    { ...proposal, changes: {} },
    { ...proposal, changes: { "evaluator/test.ts": "pass\n" } },
    {
      ...proposal,
      changes: { "worker/routes.json": '{"debug":true,"preview":true,"retry":false}\n' },
    },
    { ...proposal, changes: { "worker/routes.json": "x".repeat(300) + "\n" } },
    { ...proposal, changes: { "worker/routes.json": '{"preview":false,"retry":false}\n' } },
  ])
    assert.equal((await evaluateFixturePatch(candidate, base)).status, "refused");
  const result = await evaluateFixturePatch(
    { ...proposal, changes: { "worker/routes.json": '{"preview":true,"retry":false}\n' } },
    base,
  );
  assert.equal(result.status, "evaluated");
  assert.equal(result.packet.state, "blocked");
});

test("an already cancelled session has no draft evidence", async () => {
  assert.deepEqual(
    await evaluateFixturePatch(
      proposeFixturePatch(base, "preview-field"),
      base,
      AbortSignal.abort(),
    ),
    { status: "refused", reason: "cancelled" },
  );
});
