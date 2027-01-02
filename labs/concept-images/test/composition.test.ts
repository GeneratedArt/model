import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePng, pixelAt } from "../../../bench/browser/src/png.ts";
import { changedBounds } from "../../../packages/visual-program/src/reference.ts";
import type { VisualProgram } from "../../../packages/visual-program/src/program.ts";
import {
  compositionConditioning,
  exportRaster,
  inspectComposition,
  rasterComposition,
  repaint,
  vectorComposition,
  type Composition,
  type Layer,
} from "../src/composition.ts";

import { deriveLayout } from "../src/layout.ts";

const bg = "#13202a",
  jade = "#24af85",
  amber = "#e9b762";
const layer = (id: string, bounds: Layer["bounds"], kind: "rect" | "ellipse" = "rect"): Layer => ({
  id,
  subject: "form",
  bounds,
  z: 0,
  ink: "jade",
  opacity: 1,
  locked: false,
  mask: null,
  edge: "crisp",
  depth: 0,
  shape: { kind },
});
const base: Composition = {
  version: 1,
  approvedBrief: "sha256:" + "e".repeat(64),
  width: 96,
  height: 72,
  seed: 87,
  palette: { ground: bg, jade, amber },
  excluded: ["#ff0000"],
  background: "ground",
  layers: [],
  relations: [],
  counts: {},
  clear: [],
};

test("local conditioning follows approved shapes and excludes all locked pixels", () => {
  const plan: Composition = {
    ...base,
    layers: [
      { ...layer("paint", [0.125, 0.125, 0.5, 0.5]), depth: -1 },
      { ...layer("title", [0.375, 0.25, 0.12, 0.2]), z: 1, locked: true, depth: 1 },
    ],
    counts: { form: 2 },
    clear: [[0.75, 0.1, 0.125, 0.8]],
  };
  const rights = "sha256:" + "8".repeat(64);
  const selection = { method: "direct-image", guide: "mask", layer: "paint", rights } as const;
  assert.throws(() => compositionConditioning(plan, selection, () => false), /conditioning_denied/);
  const allowed = compositionConditioning(plan, selection, (request, layout, brief) => {
    assert.deepEqual(request, selection);
    assert.equal(layout, inspectComposition(plan).digest);
    assert.equal(brief, plan.approvedBrief);
    return true;
  });
  assert.deepEqual(allowed.editableSource, plan);
  assert.equal(allowed.source?.descriptor.format, "rgb8");
  assert.equal(allowed.guide?.descriptor.format, "gray8");
  const at = (col: number, row: number) => row * plan.width + col;
  assert.equal(allowed.guide.bytes[at(22, 18)], 255);
  assert.equal(allowed.guide.bytes[at(42, 22)], 0);
  assert.equal(allowed.guide.bytes[at(80, 18)], 0);
  assert.deepEqual(
    allowed.source.bytes.slice(at(42, 22) * 3, at(42, 22) * 3 + 3),
    new Uint8Array([36, 175, 133]),
  );
  const depth = compositionConditioning(
    plan,
    { ...selection, guide: "depth", layer: null },
    () => true,
  );
  assert.equal(depth.source, null);
  assert.equal(depth.guide?.bytes[at(22, 18)], 1);
  assert.equal(depth.guide.bytes[at(42, 22)], 255);
  const edges = compositionConditioning(
    plan,
    { ...selection, guide: "edge", layer: null },
    () => true,
  );
  assert.equal(edges.guide?.bytes[at(12, 12)], 255);
  assert.equal(edges.guide.bytes[at(22, 18)], 0);
  const video = compositionConditioning(
    plan,
    { ...selection, method: "image-to-video", guide: null, layer: null },
    () => true,
  );
  assert.equal(video.guide, null);
  assert.equal(video.source?.descriptor.artifact, allowed.source.descriptor.artifact);
  assert.throws(
    () => compositionConditioning(plan, { ...selection, layer: "title" }, () => true),
    /conditioning_denied/,
  );
});
const texture: VisualProgram = {
  version: 1,
  seed: 87,
  width: 96,
  height: 72,
  frames: 24,
  fps: 24,
  background: bg,
  palette: [amber],
  controls: [],
  nodes: [
    { id: "dots", op: "scatter", inputs: [], args: [12, 0.8, 3], stream: "grain" },
    { id: "output", op: "output", inputs: ["dots"], args: [], stream: null },
  ],
  output: "output",
};
const scenes: readonly {
  name: string;
  layout: Composition;
  sample: readonly [number, number];
  expected: readonly number[];
}[] = [
  {
    name: "three small moons",
    layout: {
      ...base,
      layers: [
        layer("first", [0.1, 0.2, 0.12, 0.18], "ellipse"),
        { ...layer("second", [0.4, 0.2, 0.12, 0.18], "ellipse"), z: 2 },
        { ...layer("third", [0.7, 0.2, 0.12, 0.18], "ellipse"), z: 4 },
      ],
      counts: { form: 3 },
    },
    sample: [15, 21],
    expected: [36, 175, 133, 255],
  },
  {
    name: "window contains amber square",
    layout: {
      ...base,
      layers: [
        layer("pane", [0.1, 0.1, 0.8, 0.8]),
        { ...layer("square", [0.35, 0.35, 0.2, 0.2]), ink: "amber", z: 2 },
      ],
      relations: [{ kind: "inside", first: "square", second: "pane", gap: 0.1 }],
    },
    sample: [43, 33],
    expected: [233, 183, 98, 255],
  },
  {
    name: "harbour to the left of beacon",
    layout: {
      ...base,
      layers: [
        layer("harbour", [0.1, 0.2, 0.15, 0.55]),
        { ...layer("beacon", [0.7, 0.2, 0.15, 0.55]), z: 1 },
      ],
      relations: [{ kind: "left-of", first: "harbour", second: "beacon", gap: 0.3 }],
      clear: [[0.32, 0.3, 0.3, 0.3]],
    },
    sample: [48, 36],
    expected: [19, 32, 42, 255],
  },
  {
    name: "TIDE exact glyphs",
    layout: {
      ...base,
      layers: [
        {
          ...layer("title", [0.11, 0.2, 0.62, 0.15]),
          subject: "copy",
          shape: { kind: "copy", text: "TIDE" },
        },
      ],
    },
    sample: [11, 15],
    expected: [36, 175, 133, 255],
  },
  {
    name: "clipped translucent bloom",
    layout: {
      ...base,
      layers: [
        {
          ...layer("flower", [0.15, 0.15, 0.6, 0.6], "ellipse"),
          mask: [0.5, 0.15, 0.25, 0.5],
          edge: "clipped",
          opacity: 0.5,
        },
      ],
    },
    sample: [34, 28],
    expected: [19, 32, 42, 255],
  },
  {
    name: "grain under glass",
    layout: {
      ...base,
      layers: [
        {
          ...layer("grain", [0.1, 0.1, 0.7, 0.7]),
          shape: { kind: "procedural", program: texture, frame: 0 },
        },
      ],
    },
    sample: [92, 69],
    expected: [19, 32, 42, 255],
  },
  {
    name: "split triangle rhythm",
    layout: {
      ...base,
      layers: [
        {
          ...layer("pulse", [0.12, 0.2, 0.64, 0.6]),
          shape: {
            kind: "polygon",
            points: [
              [0.13, 0.1],
              [0.92, 0.5],
              [0.13, 0.9],
            ],
          },
        },
        { ...layer("quiet", [0.74, 0.73, 0.14, 0.14]), ink: "amber", z: 1 },
      ],
    },
    sample: [77, 55],
    expected: [233, 183, 98, 255],
  },
  {
    name: "locked origin and movable tile",
    layout: {
      ...base,
      layers: [
        { ...layer("origin", [0.1, 0.11, 0.15, 0.15]), locked: true },
        { ...layer("tile", [0.57, 0.52, 0.2, 0.2]), ink: "amber", z: 1 },
      ],
      relations: [{ kind: "disjoint", first: "origin", second: "tile", gap: 0.15 }],
    },
    sample: [15, 12],
    expected: [36, 175, 133, 255],
  },
];

for (const fixture of scenes)
  test(fixture.name, () => {
    const svg = vectorComposition(fixture.layout);
    const png = exportRaster(fixture.layout);
    assert.equal(svg.layout, png.layout);
    assert.equal(svg.layerTree.length, fixture.layout.layers.length);
    assert.deepEqual(pixelAt(decodePng(png.png), ...fixture.sample), fixture.expected);
    assert.equal(exportRaster(fixture.layout).output, png.output);
    assert.doesNotMatch(svg.svg, /<image|data:image/u);
    for (const layer of fixture.layout.layers)
      assert.match(svg.svg, new RegExp(`id="layer-${layer.id}"`, "u"));
    if (fixture.name === "grain under glass")
      assert.equal(svg.compiler[0]?.project.status, "compiled");
    if (fixture.name === "TIDE exact glyphs") assert.match(svg.svg, /aria-label="TIDE"/u);
  });

test("rejects missing subjects, forbidden palette, overflow and impossible edges", () => {
  const three = scenes[0]?.layout;
  assert.ok(three);
  assert.throws(
    () => inspectComposition({ ...three, layers: three.layers.slice(1) }),
    /subject_count_mismatch/u,
  );
  assert.throws(
    () => inspectComposition({ ...three, palette: { ...three.palette, jade: "#ff0000" } }),
    /invalid_palette_or_clear/u,
  );
  assert.throws(
    () =>
      inspectComposition({
        ...base,
        layers: [
          { ...layer("text", [0.1, 0.1, 0.1, 0.2]), shape: { kind: "copy", text: "LONG COPY" } },
        ],
      }),
    /copy_overflow/u,
  );
  assert.throws(() => inspectComposition({ ...three, layers: [] }), /invalid_composition/u);
  const relation = { kind: "left-of", first: "third", second: "first", gap: 0 } as const;
  assert.throws(
    () => inspectComposition({ ...three, relations: [relation] }),
    /layout_constraint_unsatisfied/u,
  );
});

test("a palette swap changes the audited pixel and the layer-tree digest", () => {
  const source = scenes[1]?.layout;
  assert.ok(source);
  const altered = { ...source, palette: { ...source.palette, jade: amber, amber: jade } };
  const before = exportRaster(source);
  const after = exportRaster(altered);
  assert.deepEqual(pixelAt(decodePng(after.png), 43, 33), [36, 175, 133, 255]);
  assert.notEqual(before.layout, after.layout);
});

test("repaint preserves pixels outside the unlocked edit and reverses exactly", () => {
  const fixture = scenes.at(-1)?.layout;
  assert.ok(fixture);
  const original = exportRaster(fixture);
  const changed = repaint(fixture, original.layout, "tile", {
    ink: "jade",
    bounds: [0.61, 0.52, 0.2, 0.2],
  });
  const raster = exportRaster(changed.layout);
  const change = changedBounds(original.rgba, raster.rgba, raster.width, raster.height);
  assert.ok(change);
  assert.ok(change.left >= 54);
  assert.equal(
    repaint(changed.layout, changed.inverse.base, changed.inverse.id, changed.inverse.change)
      .digest,
    original.layout,
  );
  assert.throws(
    () =>
      repaint(fixture, original.layout, "origin", { ink: "amber", bounds: [0.1, 0.1, 0.2, 0.2] }),
    /layer_protected/u,
  );
  assert.throws(
    () => repaint(fixture, "stale", "tile", { ink: "jade", bounds: [0.61, 0.52, 0.2, 0.2] }),
    /stale_composition/u,
  );
});

test("approved layout expands exact counts without a model route", () => {
  const request = {
    approvedBrief: base.approvedBrief,
    medium: "svg",
    dimensions: [96, 72],
    seed: 87,
    palette: base.palette,
    excluded: base.excluded,
    background: base.background,
    clear: [],
    groups: [
      {
        subject: "moon",
        count: 3,
        within: [0.1, 0.2, 0.8, 0.2],
        axis: "row",
        kind: "ellipse",
        ink: "jade",
        locked: true,
      },
    ],
    copy: [{ id: "heading", text: "TIDE", within: [0.1, 0.65, 0.68, 0.15], ink: "amber" }],
  } as const;
  const result = deriveLayout(request, (candidate) => candidate === base.approvedBrief);
  assert.deepEqual(
    result.plan.layers.map(({ id }) => id),
    ["moon-1", "moon-2", "moon-3", "heading"],
  );
  assert.equal(result.route, "code-vector");
  assert.throws(() => deriveLayout(request, () => false), /layout_brief_unapproved/u);
});

test("the approved procedural kernel advances with the video tick and honours a locked layer", () => {
  const dots = texture.nodes[0];
  assert.ok(dots);
  const shape: Layer["shape"] = {
    kind: "procedural",
    frame: 0,
    program: {
      ...texture,
      nodes: [
        dots,
        { id: "drift", op: "animate", inputs: ["dots"], args: [8, 1, 0], stream: null },
        { id: "output", op: "output", inputs: ["drift"], args: [], stream: null },
      ],
    },
  };
  const study = { ...base, layers: [{ ...layer("grain", [0.18, 0.2, 0.64, 0.6]), shape }] };
  const view = { camera: { x: 0, y: 0, zoom: 1 }, poses: new Map() };
  const first = rasterComposition(study, view).rgba;
  assert.notDeepEqual(first, rasterComposition(study, { ...view, programTick: 6 }).rgba);
  assert.deepEqual(first, rasterComposition(study, { ...view, programTick: 24 }).rgba);
  const locked = { ...study, layers: study.layers.map((item) => ({ ...item, locked: true })) };
  assert.deepEqual(first, rasterComposition(locked, { ...view, programTick: 6 }).rgba);
});
