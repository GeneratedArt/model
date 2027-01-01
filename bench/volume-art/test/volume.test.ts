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

test("time-stamped vectors have an independent trilinear oracle and the same brick seams", async () => {
  const { sampleVector } = await import("../src/volume.ts");
  const recipe = { ...field, vector: { kind: "vortex", radiansPerTick: 0.75 } } as const;
  const vector = generateGrid(recipe);
  const p = [0.12, 0.6, 0.4] as const;
  const result = sampleVector(vector, p, 0);
  assert.ok(result && Math.abs(result[0] + 0.1125) < 1e-7 && Math.abs(result[1] + 0.51) < 1e-7);
  assert.equal(result[2], 0);
  assert.deepEqual(vector.values, generateGrid(field).values);
  assert.equal(validateField(recipe).bytes, 9 * 7 * 5 * 17);
  assert.throws(() => sampleVector(vector, p, 1), /stale_or_missing_volume/u);
  vector.valid.fill(0);
  assert.equal(sampleVector(vector, p, 0), null);
  const source = streamBricks(recipe, 2, new AbortController().signal);
  const a = source.next().value?.vectors,
    b = source.next().value?.vectors;
  assert.ok(a && b);
  assert.deepEqual(a.slice(-189), b.slice(0, 189));
});

test("clipping and midpoint refinement converge on a nonuniform shell", () => {
  const shell = generateGrid({
    ...field,
    form: "shells",
    shape: [25, 25, 25],
    spacing: [0.05, 0.05, 0.05],
  });
  const axial = { origin: [0.6, 0.6, -1], direction: [0, 0, 1] } as const;
  const high = [1, 0.3, 0] as const,
    low = [0, 0.18, 0.86] as const;
  const evaluate = (step: number, clip: Parameters<typeof march>[2]["clip"] = null) =>
    march(shell, axial, { ...controls, step, low, high, clip });
  const whole = evaluate(0.002),
    halve = evaluate(0.004);
  assert.ok(
    whole.alpha !== null && halve.alpha !== null && Math.abs(whole.alpha - halve.alpha) < 0.001,
  );
  const cut = evaluate(0.004, { normal: [0, 0, 1], offset: 0.6 });
  assert.ok(cut.alpha !== null && cut.alpha < whole.alpha && cut.alpha > 0);
});

test("the optical order agrees with an independent three-sample integral", () => {
  const grid = generateGrid({ ...field, shape: [2, 2, 4], spacing: [1, 1, 1] });
  grid.values.set([0.25, 0.25, 1, 1].flatMap((density) => [density, density, density, density]));
  const settings = { ...controls, step: 1, gain: 1, low: [0, 0, 1], high: [1, 0, 0] } as const;
  const forward = march(grid, { origin: [0.5, 0.5, -1], direction: [0, 0, 1] }, settings);
  const reverse = march(grid, { origin: [0.5, 0.5, 4], direction: [0, 0, -1] }, settings);
  const integrate = ([a, b, c]: [number, number, number]) =>
    a * (1 - Math.exp(-a)) +
    b * (Math.exp(-a) - Math.exp(-(a + b))) +
    c * (Math.exp(-(a + b)) - Math.exp(-(a + b + c)));
  assert.ok(forward.color && reverse.color);
  assert.ok(Math.abs(forward.color[0] - integrate([0.25, 0.625, 1])) < 1e-10);
  assert.ok(Math.abs(reverse.color[0] - integrate([1, 0.625, 0.25])) < 1e-10);
  assert.ok(reverse.color[0] - forward.color[0] > 0.1);
});

test("device comparison rejects empty, nonfinite and drifting readback", async () => {
  const { compareDevicePixels } = await import("../src/device.ts");
  const pixel = [0.2, 0.5, 0.7, 0.8];
  const repeated = Array.from({ length: 64 }, () => pixel).flat();
  assert.equal(compareDevicePixels(repeated, pixel).outcome, "match");
  assert.equal(compareDevicePixels(repeated.fill(0), pixel).outcome, "drift");
  assert.throws(() => compareDevicePixels([], pixel), /invalid_volume_device_readback/u);
  repeated[3] = NaN;
  assert.throws(() => compareDevicePixels(repeated, pixel), /invalid_volume_device_readback/u);
});

test("the ray plate applies explicit spatial axes and reports invalid pixels", async () => {
  const { rayPlate } = await import("../src/proof.ts");
  const g = generateGrid({ ...field, form: "pulse", tick: 6 });
  const result = rayPlate(g, 0, false, [10, 7], { ...controls, expectedTick: 6 });
  assert.equal(decodePng(result.png).width, 10);
  assert.equal(result.incomplete, 0);
  assert.ok(result.visits > 0);
  g.valid.fill(0);
  assert.equal(rayPlate(g, 0, false, [10, 7], { ...controls, expectedTick: 6 }).incomplete, 70);
  assert.throws(() => rayPlate(g, 0, false, [10000, 10000], controls), /volume_plate_budget/u);
});
