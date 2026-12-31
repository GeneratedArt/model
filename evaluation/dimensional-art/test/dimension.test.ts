import assert from "node:assert/strict";
import { test } from "node:test";
import { DIMENSIONAL_CASES } from "../src/index.ts";
import { evaluateDevelopment } from "../../specialist-tasks/src/index.ts";
import { context, fixtureAnswer } from "../../specialist-tasks/test/support.ts";

test("six dimensional rubrics detect a wrong model in each modality", () => {
  const cases = DIMENSIONAL_CASES;
  assert.equal(cases.length, 48);
  const expected = new Map(cases.map((item) => [item.id, [fixtureAnswer(item)]]));
  const green = evaluateDevelopment(cases, expected, context);
  assert.equal(green.accepted, 48);
  assert.equal(green.grouped.length, 6);
  const fault: Record<string, Record<string, unknown>> = {
    dimension: { domain: 3 },
    fields: { "terminal-length": 2 },
    interference: { method: "classical-walk" },
    "phase-colour": { end: 42 },
    "av-clock": { "sample-index": -1 },
    "artistic-edit": { palette: "pink" },
  };
  const faulty = new Map(
    cases.map((item) => {
      const control = fixtureAnswer(item);
      return [item.id, [{ ...control, values: { ...control.values, ...fault[item.family] } }]];
    }),
  );
  assert.equal(evaluateDevelopment(cases, faulty, context).accepted, 0);
});
