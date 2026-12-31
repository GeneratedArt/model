import assert from "node:assert/strict";
import { test } from "node:test";
import { PROGRAMMING_CASES } from "../src/index.ts";
import { evaluateDevelopment } from "../../specialist-tasks/src/index.ts";
import { context, fixtureAnswer } from "../../specialist-tasks/test/support.ts";

test("48 programming cases exercise six skills independently of run availability", () => {
  assert.equal(PROGRAMMING_CASES.length, 48);
  const fixture = new Map(PROGRAMMING_CASES.map((item) => [item.id, [fixtureAnswer(item)]]));
  const synthetic = evaluateDevelopment(PROGRAMMING_CASES, fixture, context);
  assert.equal(synthetic.grouped.length, 6);
  assert.equal(synthetic.accepted, 48);
  assert.equal(synthetic.promotionAuthorized, false);
  const choice = PROGRAMMING_CASES.find(({ family }) => family === "api-retrieval")!;
  const attempt = fixtureAnswer(choice);
  const invalid = evaluateDevelopment(
    [choice],
    new Map([
      [
        choice.id,
        [{ ...attempt, values: { ...attempt.values, "lifecycle-symbol": "inventedApi" } }],
      ],
    ]),
    context,
  );
  assert.equal(invalid.results[0]?.firstFail, "api-retrieval");
  assert.equal(
    evaluateDevelopment(
      [choice],
      new Map([[choice.id, [{ ...attempt, version: "obsolete" }]]]),
      context,
    ).results[0]?.firstFail,
    "provenance",
  );
});
