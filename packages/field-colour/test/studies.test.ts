import assert from "node:assert/strict";
import { test } from "node:test";
import { toWorkingRgb, compareAppearance, validatePalette } from "../src/palette.ts";
import {
  fieldStudy,
  layerStudies,
  pigmentPreview,
  studyPalette,
  type FieldStudy,
} from "../src/studies.ts";

test("Display P3 primaries have the independently computed linear-sRGB coordinates", () => {
  assert.deepEqual(toWorkingRgb([0, 1, 0], "srgb"), [0, 1, 0]);
  const comparison = toWorkingRgb([1, 0, 0], "display-p3");
  const expected = [1.22494, -0.042057, -0.019638];
  for (const [i, value] of comparison.entries())
    assert.ok(Math.abs(value - (expected[i] ?? NaN)) < 0.000002);
  assert.ok(compareAppearance([1, 0, 0, 1], [0.8, 0, 0, 1], "display-p3") > 0);
});

test("phase and editable hue close without a seam, while preserving inputs and geometry", () => {
  const spec = {
    version: 1,
    style: "interference",
    width: 2,
    height: 2,
    frame: 7,
    period: 20,
    readings: [0, null, 0.5, 1],
  } as const satisfies FieldStudy;
  const p = studyPalette("cyclic", 353, 0.2, true);
  const a = fieldStudy(spec, p, "srgb");
  assert.deepEqual(a, fieldStudy({ ...spec, frame: 27 }, p, "srgb"));
  assert.equal(a.samples[0]?.state, "zero");
  assert.equal(a.samples[1]?.state, "missing");
  const other = fieldStudy(spec, studyPalette("cyclic", 90, 0.2), "srgb");
  assert.deepEqual(a.ids, other.ids);
  assert.notDeepEqual(a.samples, other.samples);
  assert.equal(a.gamutMask.length, 4);
  assert.throws(
    () => validatePalette({ ...p, stops: studyPalette("cyclic", 90, 0.2).stops }),
    /locked_palette_changed/u,
  );
  assert.throws(() => fieldStudy({ ...spec, readings: [1] }, p, "srgb"), /invalid_field_study/u);
});

test("analogous, opposed and pigment preview studies preserve their controls and endpoints", () => {
  const analogous = studyPalette("analogous", 10, 0.1);
  const opposed = studyPalette("opposed", 190, 0.1);
  assert.ok((analogous.stops[0]?.l ?? 1) < (analogous.stops[2]?.l ?? 0));
  assert.equal(opposed.stops[1]?.h, null);
  const a = pigmentPreview(analogous, opposed, 0, "display-p3").reflectance;
  const b = pigmentPreview(analogous, opposed, 1, "display-p3").reflectance;
  const mixed = pigmentPreview(analogous, opposed, 0.5, "display-p3").reflectance;
  mixed.forEach((value, i) =>
    assert.ok(Math.abs(value - Math.sqrt((a[i] ?? NaN) * (b[i] ?? NaN))) < 1e-12),
  );
});

test("layered linear-light fields preserve transparent missing data", () => {
  const palette = studyPalette("cyclic", 90, 0.12);
  const base = {
    version: 1,
    style: "gradient",
    width: 1,
    height: 2,
    frame: 1,
    period: 20,
    readings: [0.5, null],
  } as const;
  const bottom = fieldStudy(base, palette, "srgb");
  const top = fieldStudy({ ...base, style: "texture", readings: [null, 0] }, palette, "srgb");
  const layered = layerStudies(bottom, top, 0.5);
  assert.deepEqual(layered.samples[0]?.premultiplied, bottom.samples[0]?.color?.linear);
  assert.deepEqual(layered.samples[0]?.missing, [false, true]);
  assert.equal(layered.samples[1]?.bytes[3], 128);
  assert.deepEqual(layered.samples[1].missing, [true, false]);
  assert.throws(
    () => layerStudies(bottom, fieldStudy(base, palette, "display-p3"), 0.5),
    /unregistered_colour_layers/u,
  );
});
