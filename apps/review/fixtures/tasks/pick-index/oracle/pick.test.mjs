import assert from "node:assert/strict";
import { test } from "node:test";
import { openSubject } from "./subject.ts";

const palette = openSubject("src/palette.mjs");
const pickAll = (length) =>
  Promise.all(Array.from({ length: 1000 }, (_, i) => palette.call("pickIndex", [i / 1000, length])));

test("every position is valid", async () => {
  for (const length of [1, 2, 5, 13]) {
    for (const position of await pickAll(length)) {
      assert.ok(Number.isInteger(position) && position >= 0 && position < length);
    }
  }
});

test("positions are equally likely", async () => {
  const counts = [0, 0, 0, 0, 0];
  for (const position of await pickAll(5)) counts[position] += 1;
  assert.deepEqual(counts, [200, 200, 200, 200, 200]);
});

test("the seeded sequence is unchanged", async () => {
  assert.equal(await palette.call("random", [7], []), 0.011704753153026104);
});
