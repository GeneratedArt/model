import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMISSIONS } from "../src/index.ts";
import { evaluateDevelopment } from "../../specialist-tasks/src/index.ts";
import { context, fixtureAnswer } from "../../specialist-tasks/test/support.ts";

test("24 commissioned variants keep each source family clustered and reject misleading units", () => {
  const driver = new Map(COMMISSIONS.map((item) => [item.id, [fixtureAnswer(item)]]));
  const report = evaluateDevelopment(COMMISSIONS, driver, context);
  assert.equal(report.accepted, 24);
  assert.equal(report.grouped.length, 6);
  assert.equal(new Set(COMMISSIONS.map(({ lineage }) => lineage)).size, 6);
  const row = COMMISSIONS[0]!;
  const attempted = fixtureAnswer(row);
  const decline = evaluateDevelopment(
    [row],
    new Map([
      [row.id, [{ ...attempted, values: { ...attempted.values, "input-unit": "seconds" } }]],
    ]),
    context,
  );
  assert.equal(decline.results[0]?.firstFail, "source");
});
