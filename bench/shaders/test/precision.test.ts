import assert from "node:assert/strict";
import { test } from "node:test";
import { PRECISION_CONTRACT, preflightField } from "../src/precision.ts";

test("precision gate distinguishes absent guarantees, malformed uniform exposures and cancellation", () => {
  assert.equal(PRECISION_CONTRACT.wgsl.sineError, null);
  assert.equal(PRECISION_CONTRACT.glsl.sineError, null);
  const settings = { width: 64, height: 48, scale: 92, denominator: 0.03, uniformBytes: 32 };
  assert.deepEqual(preflightField(settings, 32), {
    status: "ready",
    faults: [],
    sineGuarantee: null,
  });
  const result = preflightField(
    { ...settings, width: 900, scale: Infinity, denominator: 2 ** -23, uniformBytes: 28 },
    32,
  );
  assert.deepEqual(result.faults, [
    "surface_budget",
    "nonfinite_or_unqualified_scale",
    "division_cancellation",
    "uniform_buffer_layout",
  ]);
});
