import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type {
  ArtworkManifest,
  ExternalInput,
  RandomStream,
  Reproducibility,
} from "@generatedart/artwork-manifest";
import { bundleDigest, GA_FIRST8, gaFirst8 } from "@generatedart/artwork-manifest";
import { buildBoxFont, pixelAt } from "@generatedart/bench-browser";
import type { Raster } from "@generatedart/bench-browser";
import { sha256, structuredDigest } from "@generatedart/contracts";
import { RUNTIME } from "./runtime.ts";

/** One input, sent once the work has reached `frame` and before the next frame. */
export type TraceEvent =
  | { frame: number; type: "move"; x: number; y: number }
  | { frame: number; type: "down" | "up" }
  | { frame: number; type: "keydown" | "keyup"; key: string };

export const traceDigest = (trace: TraceEvent[]): string =>
  structuredDigest("bench-p5/trace/v1", trace);

export interface Work {
  name: string;
  api: "canvas2d" | "svg";
  p5: "1.11.13" | "2.4.0" | null;
  width: number;
  height: number;
  devicePixelRatio: number;
  clock: "static" | "fixed-step" | "realtime";
  frames: number[];
  /** Families that must have loaded. A substitute font is a failure, not a variation. */
  fonts: string[];
  streams: RandomStream[];
  trace: TraceEvent[] | null;
  externalInputs: ExternalInput[];
  promise: Reproducibility;
  invariants: Record<string, (raster: Raster) => boolean>;
}

export const HASH = "0xdeadbeefcafebabefeedfacedeadbeefcafebabefeedfacedeadbeefcafebabe";

const token: RandomStream = { name: "ga.rand", algorithm: "mulberry32", seeding: "token-seed" };
const p5Random: RandomStream = { name: "p5.random", algorithm: "p5-lcg", seeding: "derived" };
const p5Noise: RandomStream = {
  name: "p5.noise",
  algorithm: "p5-value-noise",
  seeding: "derived",
};

const TRACE: TraceEvent[] = [
  { frame: 0, type: "move", x: 10, y: 10 },
  { frame: 1, type: "down" },
  { frame: 2, type: "move", x: 30, y: 12 },
  { frame: 3, type: "move", x: 50, y: 40 },
  { frame: 4, type: "up" },
  { frame: 5, type: "move", x: 12, y: 50 },
  { frame: 5, type: "down" },
  { frame: 6, type: "move", x: 40, y: 52 },
  { frame: 7, type: "up" },
];

const common = {
  api: "canvas2d",
  width: 64,
  height: 64,
  devicePixelRatio: 1,
  fonts: [],
  trace: null,
  externalInputs: [],
  invariants: {},
} satisfies Partial<Work>;

const frozen = (guarantee: string): Reproducibility => ({
  class: "frozen",
  guarantee,
  checkpoints: [],
});

export const WORKS: Work[] = [
  {
    ...common,
    name: "still",
    p5: "1.11.13",
    clock: "static",
    frames: [0],
    streams: [token, p5Random, p5Noise],
    promise: frozen("The token hash fixes every pixel in the pinned environment."),
  },
  {
    ...common,
    name: "drift",
    p5: "1.11.13",
    clock: "fixed-step",
    frames: [0, 1, 30],
    streams: [token, p5Noise],
    promise: frozen("At 60 frames a second these frames have these exact pixels."),
  },
  {
    ...common,
    name: "pointer",
    p5: "1.11.13",
    clock: "fixed-step",
    frames: [0, 8],
    streams: [],
    trace: TRACE,
    externalInputs: [
      { name: "pointer", kind: "pointer", digest: traceDigest(TRACE), purpose: "Draws the lines" },
    ],
    promise: {
      class: "interactive",
      guarantee: "The same pointer path leaves the same lines.",
      traceDigest: traceDigest(TRACE),
      checkpoints: [],
    },
  },
  {
    ...common,
    name: "type",
    p5: null,
    clock: "static",
    frames: [0],
    fonts: ["Lab Boxes"],
    streams: [],
    promise: {
      class: "bounded-visual",
      guarantee: "Letter edges may be smoothed differently. Their places do not move.",
      checkpoints: [],
      maxChannelDelta: 24,
      maxChangedPixelRatio: 0.02,
    },
  },
  {
    ...common,
    name: "rings",
    api: "svg",
    p5: null,
    width: 120,
    height: 120,
    clock: "static",
    frames: [0],
    streams: [token],
    promise: frozen("The token hash fixes the drawing in the pinned environment."),
  },
  {
    ...common,
    name: "weather",
    p5: null,
    clock: "realtime",
    frames: [0],
    streams: [{ name: "math.random", algorithm: "engine-defined", seeding: "unseeded" }],
    externalInputs: [
      {
        name: "math.random",
        kind: "viewer-environment",
        digest: null,
        purpose: "Cloud positions differ at every viewing",
      },
    ],
    promise: {
      class: "variable",
      guarantee: "Every viewing has different clouds over the same ground.",
      varies: ["Cloud positions and sizes come from unseeded randomness."],
      invariants: [
        { id: "ground", statement: "Rows 48 to 63 are the ground color." },
        { id: "sky-below-clouds", statement: "Rows 40 to 47 are clear sky." },
      ],
      expectedVariation: { samples: 32, minDistinct: 24 },
    },
    invariants: {
      ground: (r) => rowsAre(r, 48, 64, [0x3a, 0x5a, 0x2a, 255]),
      "sky-below-clouds": (r) => rowsAre(r, 40, 48, [0x9c, 0xc4, 0xe4, 255]),
    },
  },
];

function rowsAre(raster: Raster, from: number, to: number, color: number[]): boolean {
  for (let y = from; y < to; y++) {
    for (let x = 0; x < raster.width; x++) {
      if (pixelAt(raster, x, y).some((v, c) => v !== color[c])) return false;
    }
  }
  return true;
}

export function workNamed(name: string): Work {
  const work = WORKS.find((w) => w.name === name);
  if (!work) throw new RangeError("no such work");
  return work;
}

/** Library bytes come from the installed package and are never copied into this repository. */
export function p5Library(version: "1.11.13" | "2.4.0"): Uint8Array {
  const load = createRequire(import.meta.url);
  const name = version === "1.11.13" ? "p5" : "p5-v2";
  // Version 2 does not export its browser build, so go through the package folder.
  return readFileSync(join(dirname(load.resolve(name)), "../lib/p5.min.js"));
}

export const LAB_FONT = buildBoxFont("Lab Boxes", [
  { character: "A", advance: 700, box: [100, 0, 600, 700] },
  { character: "B", advance: 500, box: [50, 200, 450, 500] },
]);

export function workFiles(work: Work): Map<string, Uint8Array> {
  const at = (file: string) =>
    readFileSync(new URL(`../fixtures/works/${work.name}/${file}`, import.meta.url));
  return new Map<string, Uint8Array>([
    ["index.html", at("index.html")],
    ["sketch.js", at("sketch.js")],
    ...(work.p5 ? ([["vendor/p5.min.js", p5Library(work.p5)]] as const) : []),
    ...(work.fonts.length > 0 ? ([["fonts/lab-boxes.ttf", LAB_FONT]] as const) : []),
  ]);
}

const KINDS = {
  html: ["document", "text/html"],
  js: ["code", "text/javascript"],
  ttf: ["font", "font/ttf"],
} as const;

export function describeFiles(files: ReadonlyMap<string, Uint8Array>) {
  return [...files]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([path, bytes]) => {
      const kind = KINDS[path.split(".").at(-1) as keyof typeof KINDS];
      return {
        path,
        digest: sha256(bytes),
        byteLength: bytes.byteLength,
        mediaType: kind[1],
        role: path.startsWith("vendor/") ? ("library" as const) : kind[0],
      };
    });
}

/** A draft manifest without checkpoints. Recording a replay fills those in. */
export function draftManifest(work: Work, hash = HASH): ArtworkManifest {
  const files = describeFiles(workFiles(work));
  const seeded = work.streams.some((s) => s.seeding !== "unseeded");
  const [first, ...rest] = files;
  if (!first) throw new Error("a work needs files");
  return {
    schema: "ArtworkManifest",
    schemaVersion: 1,
    id: `art_bench-p5-${work.name}`,
    status: "draft",
    artwork: {
      artistId: "artist-synthetic",
      projectId: `bench-p5-${work.name}`,
      title: `Synthetic work: ${work.name}`,
    },
    source: {
      repository: "GeneratedArt/model",
      repositoryId: null,
      commit: null,
      tag: null,
      tree: null,
    },
    bundle: {
      digest: bundleDigest(files),
      entrypoint: "index.html",
      files: [first, ...rest],
      archiveDigest: null,
    },
    dependencies: work.p5
      ? [{ name: "p5", version: work.p5, files: ["vendor/p5.min.js"], license: "LGPL-2.1" }]
      : [],
    externalInputs: structuredClone(work.externalInputs),
    seed: seeded
      ? {
          source: "sample",
          input: hash,
          mapping: GA_FIRST8,
          seed32: gaFirst8(hash),
          streams: structuredClone(work.streams),
        }
      : {
          source: "none",
          input: null,
          mapping: null,
          seed32: null,
          streams: structuredClone(work.streams),
        },
    parameters: [],
    runtime: {
      renderer: { ...RUNTIME },
      requires: { graphicsApi: work.api, extensions: [], shaderPrecision: null },
      pinnedEnvironment: null,
    },
    frame: {
      width: work.width,
      height: work.height,
      devicePixelRatio: work.devicePixelRatio,
      outputColorSpace: "srgb",
      alpha: "opaque",
      clock: {
        mode: work.clock,
        framesPerSecond: work.clock === "fixed-step" ? 60 : null,
        captureFrames: [...work.frames],
      },
    },
    reproducibility: structuredClone(work.promise),
    intentApproval: {
      status: "pending",
      approvedBy: null,
      approvedAt: null,
      intentDigest: null,
      evidenceDigest: null,
    },
    outputs: [],
    ipfs: { bundleCid: null, metadataCid: null, layout: null },
    token: null,
    mint: null,
    rights: {
      subject: null,
      graphDigest: null,
      policyVersion: null,
      license: null,
      attribution: null,
      aiDisclosure: null,
      uses: [],
    },
    provenance: {
      createdBy: "bench-p5",
      createdAt: "2026-12-24T00:00:00.000Z",
      evidenceClass: "synthetic",
      parents: [],
    },
    verification: [],
    privateProofs: [],
  };
}
