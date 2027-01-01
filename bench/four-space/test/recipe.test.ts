import assert from "node:assert/strict";
import { test } from "node:test";
import {
  audioBoundary,
  inspectDimensionalRecipe,
  type DimensionalRecipe,
} from "../../../native/contracts/dimensional-art/recipe.ts";

const recipe = "sha256:" + "c".repeat(64);
const space = (ids: readonly string[]) =>
  ids.map((id) => ({ id, role: "space" as const, unit: "m", domain: [-1, 1] as const }));
const time = { id: "t", role: "time", unit: "s", domain: [0, 1] } as const;
const base: DimensionalRecipe = {
  version: 1,
  recipe,
  kind: "scene",
  axes: [...space(["x", "y", "z"]), time],
  orientation: "right-handed",
  metric: "euclidean",
  view: { method: "direct", axes: ["x", "y", "z"] },
  camera: null,
  viewport: [96, 64],
  lattice: [],
  clock: {
    origin: 0,
    ticks: 24,
    fps: [24, 1],
    sampleRate: null,
    audioChannels: [],
    duration: [1, 1],
  },
  precision: "f64",
  streams: { layout: 42, "camera-art": 26 },
  ports: [{ id: "pose", type: "geometry", channels: 3, limit: 8, axes: ["x", "y", "z"] }],
};
const still = { ...base.clock, ticks: 1, fps: null };
const cases: readonly DimensionalRecipe[] = [
  base,
  {
    ...base,
    kind: "trajectory",
    clock: still,
    axes: space(["x"]),
    viewport: null,
    view: { method: "direct", axes: ["x"] },
    ports: [{ id: "line", type: "geometry", channels: 1, limit: 10, axes: ["x"] }],
  },
  {
    ...base,
    kind: "image",
    clock: still,
    axes: space(["x", "y"]),
    orientation: "top-left",
    view: { method: "direct", axes: ["x", "y"] },
    ports: [{ id: "path", type: "geometry", channels: 2, limit: 8, axes: ["x", "y"] }],
  },
  {
    ...base,
    kind: "volume",
    clock: still,
    axes: space(["x", "y", "z"]),
    lattice: [8, 8, 8],
    ports: [{ id: "density", type: "scalar", channels: 1, limit: 512, axes: ["x", "y", "z"] }],
  },
  {
    ...base,
    kind: "polytope",
    clock: still,
    axes: space(["x", "y", "z", "w"]),
    view: { method: "section", offset: 0, normal: [0, 0, 0, 1] },
    ports: [{ id: "edges", type: "geometry", channels: 4, limit: 32, axes: ["x", "y", "z", "w"] }],
  },
  {
    ...base,
    kind: "audio",
    axes: [time],
    orientation: "none",
    metric: "none",
    viewport: null,
    view: null,
    clock: { ...still, sampleRate: 48000, audioChannels: ["left", "right"] },
    ports: [{ id: "pcm", type: "audio", channels: 2, limit: 48000, axes: ["t"] }],
  },
  {
    ...base,
    kind: "field",
    axes: [
      ...space(["x", "y", "z"]),
      time,
      ...["temperature", "moisture", "pressure", "shear"].map((id) => ({
        id,
        role: "data" as const,
        unit: "unit",
        domain: [0, 1] as const,
      })),
    ],
    lattice: [8, 8, 8, 4, 2, 2, 2, 2],
    ports: [
      {
        id: "samples",
        type: "vector",
        channels: 4,
        limit: 8192,
        axes: ["x", "y", "z", "t", "pressure"],
      },
    ],
  },
];
for (const fixture of cases)
  test(`canonical ${fixture.kind} dimensional companion`, () => {
    const report = inspectDimensionalRecipe(fixture, recipe);
    assert.deepEqual(
      report,
      inspectDimensionalRecipe(JSON.parse(JSON.stringify(fixture)) as DimensionalRecipe, recipe),
    );
    if (fixture.kind === "audio") assert.equal(report.spatialAxes, 0);
  });
test("hour-long rational sample positions are exact floors with reproducible restarts", () => {
  let last = -1n;
  for (let i = 0; i < 108000; i++) {
    const actual = audioBoundary(i, [30000, 1001], 48000);
    const exact = BigInt(i) * 1001n * 48000n;
    assert.ok(actual > last && actual * 30000n <= exact && exact - actual * 30000n < 30000n);
    last = actual;
  }
  assert.equal(
    audioBoundary(89042, [30000, 1001], 48000, 10),
    10n + (89042n * 1001n * 48000n) / 30000n,
  );
  assert.throws(() => audioBoundary(1, [30000, 0], 48000), /invalid_rational/u);
});
test("swapped axes, wrong recipe, excessive lattice and unknown recurrence refused", () => {
  assert.throws(
    () => inspectDimensionalRecipe({ ...base, axes: [...space(["x", "z", "y"]), time] }, recipe),
    /invalid_spatial_basis/u,
  );
  assert.throws(
    () => inspectDimensionalRecipe(base, "sha256:" + "0".repeat(64)),
    /invalid_recipe_companion/u,
  );
  assert.throws(
    () => inspectDimensionalRecipe({ ...base, lattice: [512, 512, 512] }, recipe),
    /lattice_budget/u,
  );
  assert.throws(
    () => inspectDimensionalRecipe({ ...base, repeat: "unbounded" } as DimensionalRecipe, recipe),
    /invalid_recipe_companion/u,
  );
});

test("refuses ambiguous port basis and malformed companion containers", () => {
  assert.throws(
    () =>
      inspectDimensionalRecipe(
        {
          ...base,
          ports: [{ id: "mesh", type: "geometry", axes: ["x", "z", "y"], channels: 3, limit: 32 }],
        },
        recipe,
      ),
    /invalid_port/u,
  );
  for (const [gap, code] of [
    [{ axes: null }, /invalid_recipe_companion/u],
    [{ streams: null }, /invalid_seed_streams/u],
    [{ clock: { ...base.clock, duration: null } }, /invalid_rational/u],
    [{ ports: [null] }, /invalid_port/u],
    [{ view: { method: "section", normal: [0, NaN, 1], offset: 0 } }, /invalid_section/u],
  ] as const) {
    assert.throws(
      () => inspectDimensionalRecipe({ ...base, ...gap } as DimensionalRecipe, recipe),
      code,
    );
  }
});

test("stereographic poles are explicit and cannot be represented by the old manifest", () => {
  const shape = cases.find((fixture) => fixture.kind === "polytope");
  assert.ok(shape);
  const view = {
    method: "stereographic",
    axes: ["x", "y", "z"],
    depth: "w",
    pole: "negative-w",
    near: 0.08,
  } as const;
  const report = inspectDimensionalRecipe({ ...shape, view }, recipe);
  assert.ok(report.lossesForManifestV1.includes("stereographic-pole"));
  assert.throws(
    () => inspectDimensionalRecipe({ ...shape, view: { ...view, near: 0 } }, recipe),
    /invalid_stereographic_projection/u,
  );
});
