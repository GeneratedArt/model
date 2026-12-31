import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composite,
  contrastRatio,
  interference,
  fieldColour,
  labToLinear,
  lookup,
  swatch,
  validatePalette,
  type Palette,
} from "../src/palette.ts";

const red = { at: 0, l: 0.63, c: 0.24, h: 359, alpha: 1 },
  amber = { at: 0.5, l: 0.68, c: 0.22, h: 1, alpha: 1 };
const cycle: Palette = {
  version: 1,
  kind: "cyclic",
  arc: "shorter",
  stops: [red, amber, { ...red, at: 1 }],
  swatchLock: null,
};
test("cyclic wrap is seamless and achromatic hue is inherited", () => {
  assert.deepEqual(lookup(cycle, 0), lookup(cycle, 1));
  assert.equal(lookup(cycle, 0.25).h, 0);
  const grey = {
    ...cycle,
    kind: "sequential",
    stops: [
      { ...red, h: null, c: 0 },
      { ...amber, at: 1 },
    ],
  } as const;
  assert.equal(lookup(grey, 0.5).h, 1);
  assert.throws(
    () => validatePalette({ ...grey, stops: [{ ...grey.stops[0], l: 0.99 }, grey.stops[1]] }),
    /nonmonotone_lightness/u,
  );
  assert.throws(
    () => validatePalette({ ...cycle, stops: [red, { ...amber, at: 1 }] }),
    /open_palette_seam/u,
  );
});
test("known linear light and gamut conversion anchors", () => {
  assert.deepEqual(composite([1, 1, 1, 0.5], [0, 0, 0, 1], "linear-light"), [188, 188, 188, 255]);
  const compat = composite([1, 1, 1, 0.5], [0, 0, 0, 1], "encoded-compatibility");
  assert.ok(Math.abs((compat[0] ?? 0) - 127) <= 1);
  assert.deepEqual(composite([1, 0, 0, 0], [0, 0, 0, 0], "linear-light"), [0, 0, 0, 0]);
  const neutral = labToLinear([0.5, 0, 0]);
  assert.ok(neutral.every((v) => Math.abs(v - 0.125) < 1e-8));
  const strong = { ...red, h: 42, c: 0.38 };
  assert.ok(swatch(strong, "srgb").mapped);
  assert.ok(swatch(strong, "display-p3").chroma > swatch(strong, "srgb").chroma);
});
test("palette changes preserve input and geometry identities and mark uncertainty independently", () => {
  const ids = { geometry: "sha256:" + "a".repeat(64), inputs: "sha256:" + "b".repeat(64) };
  const values = [
    { phase: 0.25, magnitude: 0.5, uncertainty: 0.7 },
    { phase: 0, magnitude: null, uncertainty: 0 },
    { phase: 0, magnitude: 0, uncertainty: 0 },
  ];
  const a = fieldColour(cycle, values, "srgb", ids, true),
    b = fieldColour({ ...cycle, arc: "decreasing" }, values, "display-p3", ids, false);
  assert.equal(a.geometry, b.geometry);
  assert.equal(a.inputs, b.inputs);
  assert.equal(a.samples[0]?.overlay, "hatch");
  assert.deepEqual(
    a.samples.slice(1).map(({ state }) => state),
    ["missing", "zero"],
  );
  const locked = { ...cycle, swatchLock: validatePalette(cycle) };
  assert.throws(
    () => validatePalette({ ...locked, stops: [red, { ...amber, l: 0.7 }, { ...red, at: 1 }] }),
    /locked_palette_changed/u,
  );
});

test("moving interference repeats one full cycle and reports transparent-independent contrast", () => {
  assert.deepEqual(interference(16, 12, 0, 48), interference(16, 12, 48, 48));
  assert.notDeepEqual(interference(16, 12, 0, 48), interference(16, 12, 12, 48));
  assert.equal(contrastRatio([1, 1, 1], [0, 0, 0]), 21);
});
