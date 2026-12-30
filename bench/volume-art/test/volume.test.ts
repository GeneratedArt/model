import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePng } from "../../browser/src/png.ts";
import {
  generateGrid,
  march,
  slices,
  streamBricks,
  validateField,
  type Field,
} from "../src/volume.ts";

const field: Field = {
  version: 1,
  form: "slab",
  shape: [9, 7, 5],
  origin: [0, 0, 0],
  spacing: [0.2, 0.15, 0.35],
  tick: 0,
  period: 24,
  density: 0.65,
};
const ray = { origin: [0.8, 0.45, 3], direction: [0, 0, -1] } as const;
const controls = {
  expectedTick: 0,
  step: 0.2,
  gain: 2,
  low: [0.3, 0.4, 0.7],
  high: [0.3, 0.4, 0.7],
  clip: null,
  earlyExit: false,
} as const;
test("anisotropic uniform slab matches independent optical depth and truncated exit step", () => {
  const volume = generateGrid(field);
  const near = march(volume, ray, controls),
    fine = march(volume, ray, { ...controls, step: 0.035 });
  assert.equal(near.status, "complete");
  const expected = 1 - Math.exp(-1.4 * 0.65 * 2);
  assert.ok(Math.abs(near.alpha - expected) < 1e-7);
  assert.ok(Math.abs((fine.alpha ?? 0) - expected) < 1e-7);
  assert.ok(Math.abs(near.color[0] - 0.3 * expected) < 1e-7);
  const clip = march(volume, ray, { ...controls, clip: { normal: [0, 0, 1], offset: 0.7 } });
  assert.ok(Math.abs((clip.alpha ?? 0) - (1 - Math.exp(-0.7 * 0.65 * 2))) < 1e-7);
});
test("empty, near-opaque, missing samples and stale frame states", () => {
  assert.equal(march(generateGrid({ ...field, density: 0 }), ray, controls).alpha, 0);
  const opaque = march(generateGrid({ ...field, density: 8 }), ray, {
    ...controls,
    gain: 16,
    earlyExit: true,
  });
  assert.ok((opaque.alpha ?? 0) > 0.99999);
  const gap = generateGrid(field);
  gap.valid.fill(0);
  assert.equal(march(gap, ray, controls).status, "incomplete");
  assert.throws(
    () => march(gap, ray, { ...controls, expectedTick: 1 }),
    /stale_or_missing_volume/u,
  );
});
test("moving pulses, nested shells and bounded overlapping bricks", () => {
  const pulse = { ...field, form: "pulse" } as const;
  assert.notDeepEqual(generateGrid(pulse).values, generateGrid({ ...pulse, tick: 6 }).values);
  const shell = generateGrid({ ...field, form: "shells" });
  const atlas = slices(shell, [0, 2, 4], false);
  assert.equal(atlas.path, "slice-fallback");
  assert.equal(decodePng(atlas.png).height, 21);
  const controller = new AbortController();
  const stream = streamBricks(field, 2, controller.signal);
  const first = stream.next().value,
    second = stream.next().value;
  assert.ok(first && second);
  assert.equal(first.overlap, 1);
  assert.deepEqual(first.values.slice(-63), second.values.slice(0, 63));
  controller.abort();
  const canceled = streamBricks(field, 2, controller.signal);
  assert.throws(() => canceled.next(), { name: "AbortError" });
  assert.throws(
    () => validateField({ ...field, shape: [160, 160, 160] }, 100),
    /volume_budget_or_shape/u,
  );
});

test("paired shader uniforms bind physical ray length, texture bounds and a fixed loop budget", async () => {
  const { TEXTURE_MARCH, packRay } = await import("../src/shader.ts");
  const input = packRay([0.5, 0.5, 0], [0, 0, 0.5], [0.1, 0.2, 0.3], 0.125, 2, 1);
  assert.equal(input.byteLength, TEXTURE_MARCH.layout.bytes);
  assert.deepEqual([...input.slice(12)], [0.125, 2, 1, 0]);
  assert.match(TEXTURE_MARCH.wgsl, /textureSampleLevel/u);
  assert.match(TEXTURE_MARCH.glsl, /textureLod/u);
  assert.throws(
    () => packRay([0.5, 0.5, 0], [0, 0, 0.7], [0.1, 0.2, 0.3], 0.125, 2, 1),
    /unsupported_shader_ray/u,
  );
});
