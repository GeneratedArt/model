/** Export bounded original study files and their versioned editing controls. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { sliceAtlas, sliceLoop } from "./proof.ts";
import { fibreProof } from "../../hopf-fibres/src/proof.ts";
import { rayPlate } from "../../volume-art/src/proof.ts";
import { generateGrid, slices } from "../../volume-art/src/volume.ts";
import {
  inspectDimensionalRecipe,
  type DimensionalRecipe,
} from "../../../native/contracts/dimensional-art/recipe.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";

const directory = process.argv[2];
if (!directory || process.argv.length !== 3) throw new Error("expected_new_study_directory");
mkdirSync(directory);
const phaseControls = {
  shape: "simplex",
  normal: [0.5, 0.5, 0.5, 0.5],
  projection: { kind: "orthographic" },
  tracks: [
    { plane: "xy", offset: 0.23, revolutions: 1 },
    { plane: "zw", offset: -0.21, revolutions: 2 },
    { plane: "xz", offset: 0.27, revolutions: 0 },
  ],
  offset: 0.08,
  sweep: 0.62,
  eye: [3, 2, 4],
  span: 1.77,
  reducedMotion: false,
  transparent: true,
} as const;
const spatialClock = {
  origin: 0,
  ticks: 96,
  fps: [24, 1],
  duration: [4, 1],
  sampleRate: null,
  audioChannels: [],
} as const;
const axes = (ids: readonly string[]) =>
  ids.map((id) => ({ id, role: "space" as const, domain: [-4, 4] as const, unit: "unit" }));
const time = { id: "t", role: "time", domain: [0, 4], unit: "s" } as const;
const field = {
  version: 1,
  form: "pulse",
  shape: [72, 64, 56],
  origin: [-1, -1, -1],
  spacing: [2 / 71, 2 / 63, 2 / 55],
  tick: 17,
  period: 96,
  density: 1.65,
  vector: { kind: "vortex", radiansPerTick: 0.068 },
} as const;
const bases = [
  [0, 0, 1],
  [1, 0, 0],
  [0, 1, 0],
  [-0.8, 0, 0.6],
  [0.6, 0.8, 0],
] as const;
const fibreControls = {
  phase: 0.32,
  hue: 158,
  width: 0.065,
  eye: [3, 1.7, 4],
  pole: "negative-w",
} as const;
const clockStill = { ...spatialClock, ticks: 1, fps: null, duration: [1, 1] } as const;
const forge = (
  controls: object,
  axes: DimensionalRecipe["axes"],
  kind: DimensionalRecipe["kind"],
  view: DimensionalRecipe["view"],
  port: DimensionalRecipe["ports"][number],
  clock: DimensionalRecipe["clock"],
  lattice: DimensionalRecipe["lattice"] = [],
  extraPorts: DimensionalRecipe["ports"] = [],
) => {
  const digest = structuredDigest("dimensional-art/v1/study-controls", controls);
  const companion: DimensionalRecipe = {
    version: 1,
    recipe: digest,
    kind,
    axes,
    orientation: "right-handed",
    metric: "euclidean",
    view,
    camera: null,
    viewport: [384, 192],
    lattice,
    clock,
    precision: "f64",
    streams: {},
    ports: [port, ...extraPorts],
  };
  return { controls, companion, validation: inspectDimensionalRecipe(companion, digest) };
};
const started = performance.now();
const artifacts = new Map<string, Uint8Array>();
const saveSvg = (name: string, svg: string) => artifacts.set(name, new TextEncoder().encode(svg));
saveSvg("fourth-light.svg", sliceAtlas([0, 11, 23, 35, 47, 59, 71, 83], phaseControls).svg);
saveSvg("fourth-light-loop.svg", sliceLoop(phaseControls));
saveSvg("fourth-light-still.svg", sliceLoop({ ...phaseControls, reducedMotion: true }));
saveSvg("linked-nocturne.svg", fibreProof(bases, 1, 1, fibreControls));
saveSvg("linked-nocturne-reveal.svg", fibreProof(bases, 0.62, 1, fibreControls));
const grid = generateGrid(field);
artifacts.set("drift-chamber.png", slices(grid, [5, 14, 23, 32, 41, 50], false).png);

const volumeView = rayPlate(grid, 1, false, [160, 96], {
  expectedTick: field.tick,
  step: 0.044,
  gain: 2.45,
  clip: null,
  earlyExit: false,
  low: [0.09, 0.18, 0.44],
  high: [0.88, 0.62, 0.22],
});
artifacts.set("drift-light.png", volumeView.png);

const recipes = {
  sculpturalFourSpace: forge(
    phaseControls,
    [...axes(["x", "y", "z", "w"]), time],
    "polytope",
    { method: "section", normal: phaseControls.normal, offset: phaseControls.offset },
    { id: "shape", type: "geometry", axes: ["x", "y", "z", "w"], channels: 4, limit: 32 },
    spatialClock,
  ),
  hopfBundle: forge(
    { bases, ...fibreControls },
    axes(["x", "y", "z", "w"]),
    "polytope",
    {
      method: "stereographic",
      axes: ["x", "y", "z"],
      depth: "w",
      pole: fibreControls.pole,
      near: 0.08,
    },
    { id: "fibres", type: "geometry", axes: ["x", "y", "z", "w"], channels: 4, limit: 5120 },
    clockStill,
  ),
  movingVolume: forge(
    field,
    [...axes(["x", "y", "z"]), time],
    "volume",
    { method: "direct", axes: ["x", "y", "z"] },
    {
      id: "density",
      type: "scalar",
      axes: ["x", "y", "z", "t"],
      channels: 1,
      limit: grid.values.length,
    },
    spatialClock,
    field.shape,
    [
      {
        id: "velocity",
        type: "vector",
        axes: ["x", "y", "z", "t"],
        channels: 3,
        limit: grid.values.length,
      },
    ],
  ),
};
for (const [name, bytes] of artifacts) writeFileSync(join(directory, name), bytes);
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
writeFileSync(
  join(directory, "studies.json"),
  JSON.stringify(
    {
      version: 1,
      revision,
      evidenceClass: "synthetic",
      method: "cpu-node-reference",
      recipes,
      files: Object.fromEntries(
        [...artifacts].map(([name, bytes]) => [
          name,
          "sha256:" + createHash("sha256").update(bytes).digest("hex"),
        ]),
      ),
      volumeResidentBytes:
        grid.values.byteLength + grid.valid.byteLength + (grid.vectors?.byteLength ?? 0),
      volumeRayVisits: volumeView.visits,
      elapsedMs: performance.now() - started,
      maxRssKiB: process.resourceUsage().maxRSS,
    },
    null,
    2,
  ) + "\n",
);
