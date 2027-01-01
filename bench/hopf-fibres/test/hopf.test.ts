import assert from "node:assert/strict";
import { test } from "node:test";
import { closedLink, fibre, hopf, lift, ribbon, torusKnot } from "../src/hopf.ts";
import { fibreProof } from "../src/proof.ts";
import { sub, unit, type Vec3 } from "../../procedural-3d/src/vector.ts";

const bases: readonly Vec3[] = [
    [0, 0, 1],
    [1, 0, 0],
    [0, 1, 0],
  ],
  options = { phase: 0.31, near: 0.05, error: 0.001, maxPoints: 1024 };
test("constant base images and unit norms, with three independently measured linked pairs", () => {
  const paths = bases.map((point) => fibre(point, options));
  for (const path of paths) {
    assert.ok(path.closed);
    for (const { p } of path.samples) {
      assert.ok(Math.abs(Math.hypot(...p) - 1) < 1e-10);
      assert.ok(Math.hypot(...sub(hopf(p), path.base)) < 1e-10);
    }
    const a = path.samples[0],
      b = path.samples.at(-1);
    assert.ok(a && b && Math.hypot(...sub(a.projected, b.projected)) < 1e-9);
  }
  for (const [i, j] of [
    [0, 1],
    [0, 2],
    [1, 2],
  ]) {
    const a = paths[i ?? 0],
      b = paths[j ?? 0];
    assert.ok(a && b);
    assert.ok(Math.abs(Math.abs(closedLink(a, b)) - 1) < 0.035);
  }
});
test("antipode clipping, chart overlap and pole budget", () => {
  const pole = fibre([0, 0, -1], options),
    north = fibre([0, 0, 1], options);
  assert.ok(pole.clipped && !pole.closed);
  assert.ok(pole.samples.every(({ projected }) => Math.hypot(...projected) < 20));
  assert.throws(() => closedLink(pole, north), /link_requires_distinct_closed_fibres/u);
  assert.throws(() => closedLink(north, north), /link_requires_distinct_closed_fibres/u);
  const a = lift(unit([1, 0, 0.002])),
    b = lift(unit([1, 0, -0.002]), a);
  assert.ok(Math.hypot(...a.map((value, i) => value - (b[i] ?? 0))) < 0.01);
  assert.throws(
    () => fibre([0, 0, -1], { ...options, error: 0.00005, maxPoints: 64 }),
    /fibre_point_ceiling/u,
  );
});
test("closed strip and knot retain seam and controllable twist", () => {
  const curve = torusKnot(2, 3, 200);
  const strip = ribbon(curve, 0.12, true, 1),
    start = strip[0],
    end = strip.at(-1);
  assert.ok(start && end && Math.hypot(...sub(start.left, end.left)) < 1e-8);
  assert.notDeepEqual(ribbon(curve, 0.12, true, 0)[80], strip[80]);
  assert.match(fibreProof(bases, 0.7, 0), /id="fibre-2"/u);
});

function crossingNumber(a: ReturnType<typeof fibre>, b: ReturnType<typeof fibre>) {
  const project = ([x, y, z]: Vec3): Vec3 => [x + 0.173 * z, y + 0.137 * x + 0.211 * z, z];
  const left = a.samples.map(({ projected }) => project(projected));
  const right = b.samples.map(({ projected }) => project(projected));
  let sum = 0;
  for (let i = 1; i < left.length; i++) {
    const p = left[i - 1]!,
      u = sub(left[i]!, p);
    for (let j = 1; j < right.length; j++) {
      const q = right[j - 1]!,
        v = sub(right[j]!, q),
        d = sub(q, p);
      const det = u[0] * v[1] - u[1] * v[0];
      if (Math.abs(det) < 1e-12) continue;
      const t = (d[0] * v[1] - d[1] * v[0]) / det;
      const s = (d[0] * u[1] - d[1] * u[0]) / det;
      if (t <= 0 || t >= 1 || s <= 0 || s >= 1) continue;
      sum += Math.sign(det * (p[2] + t * u[2] - q[2] - s * v[2]));
    }
  }
  return sum / 2;
}

test("independent diagram crossings detect linking, and both pole choices clip openly", () => {
  const paths = bases.map((point) => fibre(point, options));
  for (const [i, j] of [
    [0, 1],
    [1, 2],
    [0, 2],
  ] as const) {
    assert.equal(Math.abs(crossingNumber(paths[i]!, paths[j]!)), 1);
  }
  const clipped = fibre([0, 0, -1], { ...options, pole: "negative-w" });
  assert.equal(clipped.closed, false);
  assert.ok(clipped.samples.every(({ p }) => p[3] >= -1 + options.near - 1e-10));
  assert.throws(
    () => fibre(bases[0]!, { ...options, prior: [1, 0, 0, NaN] }),
    /invalid_prior_lift/u,
  );
  assert.notEqual(fibreProof(bases, 1, 0, { hue: 0 }), fibreProof(bases, 1, 0, { hue: 30 }));
});
