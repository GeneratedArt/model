import assert from "node:assert/strict";
import { test } from "node:test";
import { CONCEPT_FAMILIES } from "../src/index.ts";
import { evaluateDevelopment } from "../../specialist-tasks/src/index.ts";
import { context, fixtureAnswer } from "../../specialist-tasks/test/support.ts";

test("24 bounded concepts keep three languages, corrections and first-failed stage", () => {
  assert.equal(CONCEPT_FAMILIES.length, 24);
  assert.equal(new Set(CONCEPT_FAMILIES.map(({ language }) => language)).size, 3);
  assert.ok(CONCEPT_FAMILIES.every(({ transcript, corrected }) => transcript !== corrected));
  const { case: item } = CONCEPT_FAMILIES[0]!;
  const attempt = fixtureAnswer(item);
  for (const [stage, changed] of [
    ["transcript", { negatives: [], valid: false }],
    ["brief", { objects: 9 }],
    ["plan", { medium: "raster" }],
    ["execution", { valid: false }],
    ["edit", { locks: ["palette"] }],
  ] as const) {
    const report = evaluateDevelopment(
      [item],
      new Map([[item.id, [{ ...attempt, values: { ...attempt.values, ...changed } }]]]),
      context,
    );
    assert.equal(report.accepted, 0);
    assert.equal(report.results[0]?.firstFail, stage);
  }
});
