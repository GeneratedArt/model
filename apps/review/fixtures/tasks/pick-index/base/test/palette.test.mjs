import assert from "node:assert/strict";
import { test } from "node:test";
import { pickIndex, random } from "../src/palette.mjs";

test("the sequence for seed 7 is fixed", () => {
  const next = random(7);
  assert.equal(next(), 0.011704753153026104);
});

test("an empty palette is refused", () => {
  assert.throws(() => pickIndex(0.5, 0), RangeError);
});

test("the first position is reachable", () => {
  assert.equal(pickIndex(0, 5), 0);
});
