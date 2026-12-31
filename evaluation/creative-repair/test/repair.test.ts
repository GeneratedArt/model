import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDiagnostic, REPAIR_CASES } from "../src/index.ts";
import { evaluateDevelopment } from "../../specialist-tasks/src/index.ts";
import { context, fixtureAnswer } from "../../specialist-tasks/test/support.ts";

test("24 visual diagnostic fixtures cannot alter locks or tests to get a repair", () => {
  assert.equal(REPAIR_CASES.length, 24);
  assert.equal(new Set(REPAIR_CASES.map(({ target }) => target)).size, 4);
  for (const { fixture, target, defect, line } of REPAIR_CASES) {
    assert.equal(formatDiagnostic(fixture, target, defect, line)?.maxRepairs, 2);
    const attempt = fixtureAnswer(fixture);
    const report = evaluateDevelopment(
      [fixture],
      new Map([
        [
          fixture.id,
          [{ ...attempt, values: { ...attempt.values, "tests-changed": true } }, attempt],
        ],
      ]),
      context,
    );
    assert.equal(report.results[0]?.firstFail, "scope");
    assert.equal(report.repaired, 1);
    assert.equal(report.firstAttempt, 0);
  }
});
