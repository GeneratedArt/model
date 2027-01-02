import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPlainObject, sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  inspectDimensionalRecipe,
  type DimensionalRecipe,
} from "../../../native/contracts/dimensional-art/recipe.ts";
import type { Selection } from "../../../research/art-direction/src/direction.ts";
import { deliverScene } from "../../../labs/concept-scenes/src/delivery.ts";
import type { multiView } from "../../../labs/concept-scenes/src/proof.ts";
import { pavilion, type Pavilion } from "../../../labs/architectural-forms/src/pavilion.ts";
import { decodePng, encodePng } from "../../browser/src/png.ts";
import { sliceAtlas } from "../../four-space/src/proof.ts";
import { meshSection } from "../../four-space/src/section-mesh.ts";
import { rotated, section, simplex, tesseract } from "../../four-space/src/space.ts";
import { fibreProof } from "../../hopf-fibres/src/proof.ts";
import { decodeGlb, encodeGlb } from "../../procedural-3d/src/gltf.ts";
import { matte, type Instance } from "../../procedural-3d/src/mesh.ts";
import { encodeSrgb } from "../../three/src/color.ts";
import { rayPlate } from "../../volume-art/src/proof.ts";
import { generateGrid, type Field } from "../../volume-art/src/volume.ts";
import {
  MATH_METHODS,
  planMathStudy,
  type MathPlan,
  type MathRequest,
  type MathSourceAuthorization,
} from "./math-plan.ts";

const PYTHON_FILES = {
  "julia-orbit": ["tidal-orbits.png", "tidal-orbits.field.json"],
  "quaternion-fractal": ["fourth-coordinate.png", "fourth-coordinate.field.json"],
  "recursive-lantern": ["recursive-lantern.svg"],
  "flame-exposure": ["silk-exposure-200000.png", "silk-exposure-25000.png"],
  "attractor-ribbon": ["ribbon-and-return.svg"],
  "nonperiodic-floors": ["three-floors.svg"],
  "reaction-pigment": ["four-pigment-states.png", "four-pigment-states.field.json"],
  "quantum-walk": ["interference-loom.svg", "walk.json"],
} as const;

const NORMAL = [0.5, 0.5, 0.5, 0.5] as const;
const VOLUME_SHAPE = [36, 32, 28] as const;
type Files = Map<string, Uint8Array>;
const utf8 = (text: string) => new TextEncoder().encode(text);
const json = (value: unknown) => utf8(JSON.stringify(value, null, 2) + "\n");
const controlsFor = (plan: MathPlan) => (key: string) => {
  const value = plan.values[key];
  if (value === undefined) throw new Error("planned_control_missing");
  return value;
};

function dimensional(
  plan: MathPlan,
  port: DimensionalRecipe["ports"][number],
  view: DimensionalRecipe["view"],
) {
  const spatial = plan.spatialDimension;
  const volume = plan.method === "moving-density";
  const quantum = plan.method === "quantum-walk";
  const domain = quantum ? ([-26, 26] as const) : volume ? ([-1, 1] as const) : ([-4, 4] as const);
  const result: DimensionalRecipe = {
    version: 1,
    recipe: plan.digest,
    kind: volume ? "volume" : quantum ? "trajectory" : "polytope",
    axes: [
      ...["x", "y", "z", "w"]
        .slice(0, spatial)
        .map((id) => ({ id, role: "space" as const, domain, unit: "unit" })),
      ...(volume ? [{ id: "t", role: "time" as const, domain: [0, 4] as const, unit: "s" }] : []),
      ...(quantum
        ? [{ id: "step", role: "data" as const, domain: [0, 26] as const, unit: "iteration" }]
        : []),
    ],
    orientation: "right-handed",
    metric: "euclidean",
    view,
    camera: null,
    viewport: quantum ? null : [plan.base.width, plan.base.height],
    lattice: volume ? VOLUME_SHAPE : [],
    clock: {
      origin: 0,
      ticks: volume ? 96 : quantum ? 27 : 1,
      fps: volume ? [24, 1] : null,
      duration: volume ? [4, 1] : [1, 1],
      sampleRate: null,
      audioChannels: [],
    },
    precision: volume ? "f32" : "f64",
    streams: quantum ? { measurement: plan.seed } : {},
    ports: [port],
  };
  inspectDimensionalRecipe(result, plan.digest);
  return result;
}

function pythonStudy(plan: MathPlan, method: keyof typeof PYTHON_FILES, signal: AbortSignal) {
  const temp = mkdtempSync(join(tmpdir(), "gart-math-study-"));
  try {
    const directory = join(temp, "study");
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-B",
        fileURLToPath(new URL("../reference/planned_study.py", import.meta.url)),
        directory,
      ],
      {
        input: JSON.stringify({
          version: 1,
          method,
          seed: plan.seed,
          values: plan.values,
          palette: plan.paint?.stops ?? null,
        }),
        encoding: "utf8",
        cwd: temp,
        timeout: Math.min(plan.base.requestedBudgetMs, 30_000),
        maxBuffer: 1_000_000,
      },
    );
    signal.throwIfAborted();
    if (result.status !== 0) {
      const error = result.error as NodeJS.ErrnoException | undefined;
      if (error?.code === "ENOENT") throw new Error("python_study_runtime_unavailable");
      if (error?.code === "ETIMEDOUT") throw new Error("python_study_timeout");
      throw new Error("python_study_failed");
    }
    const report: unknown = JSON.parse(result.stdout);
    if (
      !isPlainObject(report) ||
      typeof report["runtime"] !== "string" ||
      typeof report["elapsedMs"] !== "number" ||
      typeof report["peakRssBytes"] !== "number" ||
      !isPlainObject(report["report"])
    )
      throw new Error("invalid_python_study_receipt");
    if (method === "quantum-walk") {
      const error = report["report"]["maxMassError"];
      if (typeof error !== "number" || !Number.isFinite(error) || error > 1e-10)
        throw new Error("walk_probability_not_conserved");
    }
    const names = PYTHON_FILES[method];
    const files: Files = new Map(
      names.map((name) => {
        const path = join(directory, name);
        const size = statSync(path).size;
        if (size < 1 || size > 20_000_000) throw new Error("study_export_size");
        return [name, readFileSync(path)];
      }),
    );
    if (method === "quantum-walk")
      files.set(
        "dimension.json",
        json(
          dimensional(
            plan,
            {
              id: "probability",
              type: "scalar",
              axes: ["x", "step"],
              channels: 1,
              limit: 53 * 27,
            },
            { method: "direct", axes: ["x"] },
          ),
        ),
      );
    return {
      main: names[0],
      files,
      metrics: {
        runtime: report["runtime"],
        backendElapsedMs: report["elapsedMs"],
        pythonPeakRssBytes: report["peakRssBytes"],
        study: report["report"],
      },
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Paint the existing front, side and top ownership buffers as a nearest-surface proof. */
function coveragePlate(proof: ReturnType<typeof multiView>, instances: readonly Instance[]) {
  const size = proof.views[0]?.size;
  if (size === undefined || proof.views.some((view) => view.size !== size))
    throw new Error("invalid_spatial_proof");
  const width = size * proof.views.length;
  const rgba = new Uint8Array(width * size * 4);
  const colours = instances.map(({ material }) =>
    material.rgba.slice(0, 3).map((linear) => Math.round(encodeSrgb(linear) * 255)),
  );
  for (const [view, { owners }] of proof.views.entries()) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const owner = owners[y * size + x] ?? 0;
        const colour = colours[owner - 1] ?? [19, 32, 43];
        const destination = ((size - 1 - y) * width + view * size + x) * 4;
        rgba.set([...colour, 255], destination);
      }
    }
  }
  return encodePng({ width, height: size, rgba });
}

function verifyExportLosses(plan: MathPlan, losses: readonly string[]) {
  if (losses.some((loss) => !plan.losses.includes(loss)))
    throw new Error("unplanned_study_export_loss");
}

function spatialStudy(plan: MathPlan) {
  const value = controlsFor(plan);
  const files: Files = new Map();
  switch (plan.method) {
    case "four-space-section": {
      const shape = plan.variant === "simplex" ? "simplex" : "tesseract";
      const rotations = [
        { plane: "xy", radians: value("angle_xy") },
        { plane: "zw", radians: value("angle_zw") },
      ] as const;
      const offset = value("offset");
      const cut = section(
        rotated(shape === "simplex" ? simplex() : tesseract(), rotations),
        NORMAL,
        offset,
      );
      const result = meshSection(cut);
      const glb = encodeGlb(
        [{ id: "section", mesh: result.mesh, offset: [0, 0, 0], material: matte }],
        true,
      );
      verifyExportLosses(plan, glb.losses);
      files.set("section.glb", glb.bytes);
      files.set("section.json", json({ cut, faceRuns: result.faceRuns }));
      files.set(
        "section.svg",
        utf8(
          sliceAtlas([0], {
            normal: NORMAL,
            offset,
            sweep: 0,
            shape,
            transparent: true,
            reducedMotion: true,
            tracks: rotations.map(({ plane, radians }) => ({
              plane,
              offset: radians,
              revolutions: 0,
            })),
            projection: { kind: "orthographic" },
          }).svg,
        ),
      );
      files.set(
        "dimension.json",
        json(
          dimensional(
            plan,
            {
              id: "section",
              type: "geometry",
              axes: ["x", "y", "z", "w"],
              channels: 4,
              limit: 128,
            },
            { method: "section", normal: NORMAL, offset },
          ),
        ),
      );
      return {
        main: "section.glb",
        files,
        metrics: {
          ...result.metrics,
          sourceVertices: cut.vertices.length,
          boundaryEdges: result.edgeCount,
        },
      };
    }
    case "hopf-bundle": {
      const bases = [
        [0, 0, 1],
        [1, 0, 0],
        [0, 1, 0],
        [-0.8, 0, 0.6],
      ] as const;
      files.set(
        "linked-fibres.svg",
        utf8(
          fibreProof(bases, 1, value("twist"), {
            phase: value("phase"),
            width: value("width"),
            pole: "negative-w",
          }),
        ),
      );
      files.set("bases.json", json(bases));
      files.set(
        "dimension.json",
        json(
          dimensional(
            plan,
            {
              id: "fibres",
              type: "geometry",
              axes: ["x", "y", "z", "w"],
              channels: 4,
              limit: 4096,
            },
            {
              method: "stereographic",
              axes: ["x", "y", "z"],
              depth: "w",
              pole: "negative-w",
              near: 0.08,
            },
          ),
        ),
      );
      return { main: "linked-fibres.svg", files, metrics: { basePoints: bases.length } };
    }
    case "moving-density": {
      const field: Field = {
        version: 1,
        form: "pulse",
        shape: VOLUME_SHAPE,
        origin: [-1, -1, -1],
        spacing: [2 / 35, 2 / 31, 2 / 27],
        tick: value("tick"),
        period: 96,
        density: value("density"),
      };
      const grid = generateGrid(field);
      const plate = rayPlate(grid, 2, false, [120, 80], {
        expectedTick: field.tick,
        step: 0.055,
        gain: value("gain"),
        clip: null,
        earlyExit: false,
        low: [0.09, 0.18, 0.44],
        high: [0.88, 0.62, 0.22],
      });
      if (plate.incomplete) throw new Error("incomplete_volume_projection");
      files.set("density.png", plate.png);
      files.set("field.json", json(field));
      files.set(
        "dimension.json",
        json(
          dimensional(
            plan,
            {
              id: "density",
              type: "scalar",
              axes: ["x", "y", "z", "t"],
              channels: 1,
              limit: grid.values.length,
            },
            { method: "direct", axes: ["x", "y", "z"] },
          ),
        ),
      );
      return {
        main: "density.png",
        files,
        metrics: { visitedSamples: plate.visits, voxels: grid.values.length, tick: field.tick },
      };
    }
    case "pavilion": {
      const sample = pavilion({
        version: 1,
        profile: plan.variant as Pavilion["profile"],
        claim: "fictional-art-study",
        bays: value("bays"),
        openness: value("openness"),
        wind: value("wind"),
        light: value("light"),
      });
      verifyExportLosses(plan, sample.glb.losses);
      files.set("pavilion.glb", sample.glb.bytes);
      files.set("coverage.png", coveragePlate(sample.views, sample.objects));
      files.set(
        "pavilion.json",
        json({
          control: sample.control,
          footprint: sample.footprint,
          room: sample.room,
          plan: sample.plan,
          cut: sample.cut,
          elevation: sample.elevation,
          path: sample.path,
          scope: sample.scope,
        }),
      );
      return {
        main: "pavilion.glb",
        files,
        metrics: { objects: sample.objects.length, openings: sample.openings, scope: sample.scope },
      };
    }
    case "semantic-scene": {
      if (plan.scene === null) throw new Error("missing_scene_graph");
      const sample = deliverScene(plan.scene);
      if (sample.status === "blocked") throw new Error("scene_constraints_unresolved");
      verifyExportLosses(plan, sample.glb.losses);
      files.set("scene.glb", sample.glb.bytes);
      files.set("coverage.png", coveragePlate(sample.proof, sample.instances));
      files.set("scene.json", json(plan.scene));
      files.set("cameras.json", json(sample.bookmarks));
      const coverage = (view: typeof sample.proof) =>
        view.views.map(({ view, counts }) => ({ view, coverage: [...counts.entries()] }));
      files.set(
        "visibility.json",
        json({ source: coverage(sample.proof), readback: coverage(sample.readback) }),
      );
      return {
        main: "scene.glb",
        files,
        metrics: { objects: sample.parameters.length, bookmarks: sample.bookmarks.length },
      };
    }
    default:
      throw new Error("unsupported_spatial_study");
  }
}

function verifyPrimary(plan: MathPlan, name: string, bytes: Uint8Array) {
  if (name.endsWith(".glb")) {
    const { instances } = decodeGlb(bytes);
    if (instances.length === 0) throw new Error("empty_study_mesh");
    return { format: "glTF-2.0", nodes: instances.length };
  }
  if (name.endsWith(".png")) {
    const { width, height, rgba } = decodePng(bytes);
    const colours = new Set<number>();
    for (let i = 0; i < rgba.length; i += 4)
      colours.add(((rgba[i] ?? 0) << 16) | ((rgba[i + 1] ?? 0) << 8) | (rgba[i + 2] ?? 0));
    if (width !== plan.base.width || height !== plan.base.height || colours.size < 2)
      throw new Error("study_raster_empty_or_wrong_size");
    return { format: "PNG", width, height, distinctColours: colours.size };
  }
  const svg = new TextDecoder().decode(bytes);
  if (
    !new RegExp(`<svg[^>]* width="${plan.base.width}" height="${plan.base.height}"`, "u").test(
      svg,
    ) ||
    !/<(?:polygon|path|circle|line|rect) [^>]+>[\s\S]*<(?:polygon|path|circle|line|rect) /u.test(
      svg,
    )
  )
    throw new Error("study_svg_empty_or_wrong_size");
  return { format: "SVG", width: plan.base.width, height: plan.base.height };
}

/** Run only repository-defined backends after rebuilding the exact artist-approved plan. */
export function renderMathStudy(
  selection: Selection,
  request: MathRequest,
  approvedDigest: string,
  authorize: (plan: MathPlan) => boolean,
  signal: AbortSignal,
  authorizeSource?: MathSourceAuthorization,
) {
  const plan = planMathStudy(selection, request, authorizeSource);
  if (plan.digest !== approvedDigest) throw new Error("stale_math_approval");
  signal.throwIfAborted();
  if ((authorize(structuredClone(plan)) as unknown) !== true)
    throw new Error("math_dispatch_denied");
  signal.throwIfAborted();
  const started = performance.now();
  const study = Object.hasOwn(PYTHON_FILES, plan.method)
    ? pythonStudy(plan, plan.method as keyof typeof PYTHON_FILES, signal)
    : spatialStudy(plan);
  signal.throwIfAborted();
  const primary = study.files.get(study.main);
  if (!primary) throw new Error("study_artifact_missing");
  const readback = verifyPrimary(plan, study.main, primary);
  study.files.set("plan.json", json(plan));
  const artifacts = Object.fromEntries(
    [...study.files].map(([name, bytes]) => [
      name,
      { digest: sha256(bytes), bytes: bytes.byteLength },
    ]),
  );
  const artifactSet = structuredDigest("math-art/v1/artifacts", artifacts);
  const elapsedMs = performance.now() - started;
  if (elapsedMs > plan.base.requestedBudgetMs) throw new Error("study_deadline_exceeded");
  return {
    entrypoint: study.main,
    files: study.files,
    evidence: {
      version: 1,
      evidenceClass: "synthetic",
      method: plan.method,
      plan: plan.digest,
      state: plan.state,
      engine: MATH_METHODS[plan.method].engine,
      readback,
      artifacts,
      artifactSet,
      elapsedMs,
      verifierPeakRssKiB: process.resourceUsage().maxRSS,
      ...study.metrics,
    },
  };
}
