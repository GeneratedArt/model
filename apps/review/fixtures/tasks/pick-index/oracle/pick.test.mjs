import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { pickIndex, random } = await import(
  pathToFileURL(`${process.env.GART_SUBJECT}/src/palette.mjs`).href
);

test("every position is valid", () => {
  for (const length of [1, 2, 5, 13]) {
    for (let i = 0; i < 1000; i++) {
      const position = pickIndex(i / 1000, length);
      assert.ok(Number.isInteger(position) && position >= 0 && position < length);
    }
  }
});

test("positions are equally likely", () => {
  const counts = [0, 0, 0, 0, 0];
  for (let i = 0; i < 1000; i++) counts[pickIndex(i / 1000, 5)] += 1;
  assert.deepEqual(counts, [200, 200, 200, 200, 200]);
});

test("the seeded sequence is unchanged", () => {
  assert.equal(random(7)(), 0.011704753153026104);
});
