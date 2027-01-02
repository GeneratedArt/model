import assert from "node:assert/strict";
import { test } from "node:test";
import { mulberry32, poissonDisk } from "../../../bench/algorithms/src/library/random.ts";
import { observePointDistribution } from "../src/point-distribution.ts";

test("the exploratory distribution check separates lattices and jittered lattices from a seeded control", () => {
  const grid = Array.from({ length: 64 }, (_, i) => [i % 8, Math.floor(i / 8)] as const);
  const jitter = grid.map(
    ([x, y], i) => [x + Math.sin(i * 5) * 0.08, y + Math.cos(i * 7) * 0.08] as const,
  );
  const rotated = jitter.map(([x, y]) => [(x - y) / Math.SQRT2, (x + y) / Math.SQRT2] as const);
  const sampled = poissonDisk(10, 10, 1, mulberry32(29));
  assert.equal(observePointDistribution(grid, "fixed").indication, "fixed-pattern");
  assert.equal(observePointDistribution(grid, "stochastic").indication, "lattice-like");
  const a = observePointDistribution(jitter, "stochastic");
  const b = observePointDistribution(rotated, "stochastic");
  assert.equal(a.indication, "lattice-like");
  assert.ok(Math.abs(a.directionalOrder - b.directionalOrder) < 1e-10);
  const observed = observePointDistribution(sampled, "stochastic");
  assert.equal(observed.indication, "no-axis-concentration");
  assert.ok(observed.minimumSeparation >= 1 - 1e-10);
  assert.equal(observed.qualificationAuthorized, false);
  assert.throws(() => observePointDistribution([...grid, [0, 0]], "stochastic"), /duplicate/);
});
