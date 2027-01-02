import assert from "node:assert/strict";
import { test } from "node:test";
import { compareLinearReadback } from "../src/readback.ts";

test("linear readback localizes a tolerated change and first channel outside tolerance", () => {
  const oracle = Uint8Array.of(12, 21, 33, 255, 88, 98, 22, 255);
  const witness = [13, 21, 33, 255, 88, 120, 22, 251];
  const result = compareLinearReadback(oracle, witness, 1, 2, 1);
  assert.equal(result.status, "compared");
  assert.deepEqual(result.first, { x: 0, y: 1, channel: 1, expected: 98, actual: 120 });
  assert.equal(result.changedShare, 0.5);
  assert.equal(result.outside, 2);
  assert.notEqual(result.observedDigest, result.referenceDigest);
  const exact = compareLinearReadback(oracle, Array.from(oracle), 1, 2, 0);
  assert.equal(exact.status, "compared");
  assert.equal(exact.observedDigest, exact.referenceDigest);
  assert.equal(exact.first, null);
});

test("short, nonfinite and unbounded samples refuse before comparison", () => {
  const pixel = Uint8Array.of(1, 2, 3, 4);
  assert.equal(compareLinearReadback(pixel, [1, 2], 1, 1, 0).status, "refused");
  assert.equal(compareLinearReadback(pixel, [Infinity, 2, 3, 4], 1, 1, 0).status, "refused");
  assert.equal(compareLinearReadback(pixel, [1, 2, 3, 4], 1e9, 1e9, 0).status, "refused");
});
