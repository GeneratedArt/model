import { readFileSync } from "node:fs";
import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  type ArtworkManifest,
  type BundleFile,
  GA_FIRST8,
  bundleDigest,
  intentDigest,
  judgeReferenceReplay,
  manifestDigest,
  rasterDigest,
  recipeDigest,
  sampleDigest,
  serializeManifest,
  validateManifest,
} from "../../../packages/artwork-manifest/src/index.ts";
import {
  compileProject,
  TARGETS,
  type Compiled,
} from "../../../packages/creative-compiler/src/compiler.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { programDigest, type VisualProgram } from "../../../packages/visual-program/src/program.ts";
import { changedBounds, rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { synthesize } from "../../../research/creative-program-synthesis/src/synthesis.ts";

const FIXTURE = "gradient-grid";
const PRESETS = { lagoon: ["#79e5ca", "#ffc889"], dusk: ["#b29dff", "#ffd0ac"] } as const;
const WHEN = "2026-01-01T00:00:00.000Z";
const RIGHTS = structuredDigest("creative-demo/v1/fixture-grant", {
  scope: "synthetic-local-evaluate",
  fixture: FIXTURE,
});
const FRAMES = [0, 15, 30];
const REFERENCE = structuredDigest("creative-demo/v1/cpu-reference", {
  raster: sha256(
    readFileSync(new URL("../../../packages/visual-program/src/reference.ts", import.meta.url)),
  ),
  kernel: sha256(
    readFileSync(new URL("../../../packages/visual-program/src/kernel.mjs", import.meta.url)),
  ),
});

interface Request {
  readonly fixture: string;
  readonly seed: number;
  readonly preset: keyof typeof PRESETS;
}
type DemoStep = "admission" | "synthesis" | "compilation" | "baseline" | "replays" | "edit";

interface Ports {
  readonly authorize: (request: Request, fixtureGrant: string) => boolean;
  readonly render: typeof rasterReference;
  readonly onStep?: (step: DemoStep) => void;
  readonly signal?: AbortSignal;
}

function manifest(
  request: Request,
  project: Compiled,
  program: VisualProgram,
  checkpoints: readonly {
    readonly frame: number;
    readonly rgbaDigest: string;
  }[],
): ArtworkManifest {
  if (project.graph !== programDigest(program) || project.dependency !== "complete") {
    throw new Error("source_lineage_mismatch");
  }
  const descriptions = Object.entries(project.files).map(([path, text]): BundleFile => ({
    path,
    digest: sha256(text),
    byteLength: Buffer.byteLength(text),
    mediaType: path.endsWith(".mjs")
      ? "text/javascript"
      : path.endsWith(".html")
        ? "text/html"
        : "text/markdown",
    role: path.endsWith(".mjs") ? "code" : "document",
  }));
  const [first, ...rest] = descriptions;
  if (!first) throw new Error("empty_project");
  const files: [BundleFile, ...BundleFile[]] = [first, ...rest];
  return validateManifest({
    schema: "ArtworkManifest",
    schemaVersion: 1,
    id: `art_fixture-${request.seed}-${request.preset}`,
    status: "draft",
    artwork: {
      artistId: "fixture-author",
      projectId: "creative-demo",
      title: "Original synthetic procedural study",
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
      entrypoint: project.entrypoint,
      files,
      archiveDigest: null,
    },
    dependencies: [],
    externalInputs: [],
    seed: {
      source: "fixed",
      input: request.seed.toString(16).padStart(8, "0"),
      mapping: GA_FIRST8,
      seed32: request.seed,
      streams: program.nodes.flatMap(({ stream }) =>
        stream === null ? [] : [{ name: stream, algorithm: "mulberry32", seeding: "derived" }],
      ),
    },
    parameters: program.controls.map(({ name, value, unit }) => ({
      name,
      value,
      type: Number.isSafeInteger(value) ? "integer" : "number",
      unit,
    })),
    runtime: {
      renderer: { name: "creative-cpu-reference", revision: "v1", digest: REFERENCE },
      requires: { graphicsApi: "canvas2d", extensions: [], shaderPrecision: null },
      pinnedEnvironment: null,
    },
    frame: {
      width: program.width,
      height: program.height,
      devicePixelRatio: 1,
      outputColorSpace: "srgb",
      alpha: "opaque",
      clock: { mode: "fixed-step", framesPerSecond: program.fps, captureFrames: FRAMES },
    },
    reproducibility: {
      class: "frozen",
      guarantee: "Exact decoded pixels in the fixture CPU reference.",
      checkpoints,
    },
    intentApproval: {
      status: "pending",
      approvedBy: null,
      approvedAt: null,
      intentDigest: null,
      evidenceDigest: null,
      sampleDigest: null,
    },
    outputs: [],
    ipfs: { bundleCid: null, metadataCid: null, layout: null },
    token: null,
    mint: null,
    rights: { subject: null, graphDigest: null, policyVersion: null, license: null, uses: [] },
    provenance: {
      createdBy: "fixture-author",
      createdAt: WHEN,
      evidenceClass: "synthetic",
      parents: [],
    },
    verification: [],
    privateProofs: [],
  });
}

function draw(program: VisualProgram, render: Ports["render"]) {
  return FRAMES.map((frame) => {
    const { width, height, rgba } = render(program, frame);
    if (width !== program.width || height !== program.height)
      throw new Error("reference_dimensions_differ");
    return { frame, rgbaDigest: rasterDigest(width, height, rgba), changedPixelRatio: null };
  });
}

export function runDemo(
  request: Request,
  ports: Ports = {
    authorize: ({ fixture, preset }, grant) =>
      fixture === FIXTURE && Object.hasOwn(PRESETS, preset) && grant === RIGHTS,
    render: rasterReference,
  },
) {
  if (
    Object.keys(request).length !== 3 ||
    request.fixture !== FIXTURE ||
    !Object.hasOwn(PRESETS, request.preset) ||
    !Number.isSafeInteger(request.seed) ||
    request.seed < 0 ||
    request.seed > 0xffffffff
  )
    throw new Error("invalid_fixture_request");
  if ((ports.authorize({ ...request }, RIGHTS) as unknown) !== true)
    throw new Error("fixture_rights_denied");
  ports.signal?.throwIfAborted();
  const render: Ports["render"] = (program, frame) => {
    ports.signal?.throwIfAborted();
    const result = ports.render(program, frame);
    ports.signal?.throwIfAborted();
    return result;
  };
  ports.onStep?.("admission");
  const intent = {
    version: 1 as const,
    briefDigest: structuredDigest("creative-demo/v1/brief", request.fixture),
    target: "canvas" as const,
    width: 96,
    height: 96,
    frames: 48,
    seed: request.seed,
    palette: PRESETS[request.preset],
    arrangement: "constellation" as const,
    motion: true,
    fixedFocus: true,
    density: 18,
    lockedDensity: true,
  };
  const proposal = synthesize(intent).candidates[0];
  if (!proposal) throw new Error("fixture_candidate_unavailable");
  ports.onStep?.("synthesis");
  const program = proposal.program;
  const compiled = compileProject(program, { target: "canvas", revision: TARGETS.canvas });
  if (compiled.status !== "compiled") throw new Error("fixture_compile_failed");

  ports.onStep?.("compilation");
  const frames = draw(program, render);
  const draft = manifest(
    request,
    compiled,
    program,
    frames.map(({ frame, rgbaDigest }) => ({ frame, rgbaDigest })),
  );
  const recipe = recipeDigest(draft);
  ports.onStep?.("baseline");
  const replay = () =>
    judgeReferenceReplay(draft, {
      recipeDigest: recipe,
      rendererDigest: REFERENCE,
      externalInputs: [],
      frames: draw(program, render),
      traceDigest: null,
      states: [],
      invariants: [],
      variation: null,
    });
  const replays = [replay(), replay()];
  ports.onStep?.("replays");
  const control = program.controls.find(({ name }) => name === "sway");
  if (!control) throw new Error("missing_motion_control");
  const modified = applyEdit(program, {
    base: compiled.graph,
    changes: [{ control: control.name, from: control.value, to: 14 }],
  });
  const before = render(program, 15);
  const after = render(modified.program, 15);
  const overlay = changedBounds(before.rgba, after.rgba, before.width, before.height);
  const focalPixels = [
    [48, 48],
    [48, 47],
    [47, 48],
    [49, 48],
    [48, 49],
  ];
  const lockedCentre = focalPixels.every(([x, y]) => {
    const offset = ((y ?? 0) * before.width + (x ?? 0)) * 4;
    return before.rgba
      .subarray(offset, offset + 4)
      .every((channel, i) => channel === after.rgba[offset + i]);
  });
  const undo = applyEdit(modified.program, modified.inverse);
  ports.onStep?.("edit");
  return {
    version: 1,
    evidenceClass: "synthetic" as const,
    fixture: request.fixture,
    fixtureGrant: RIGHTS,
    seed: request.seed,
    preset: request.preset,
    method: proposal.method,
    runtime: "bounded_cpu_reference",
    project: compiled.digest,
    graph: compiled.graph,
    source: compiled.files,
    recipe,
    intent: intentDigest(draft),
    sample: sampleDigest(draft),
    manifest: manifestDigest(draft),
    manifestBytes: serializeManifest(draft),
    frames,
    replays,
    edit: {
      control: control.name,
      before: control.value,
      after: 14,
      overlay,
      lockedCentre,
      undoRestored: undo.digest === compiled.graph,
    },
    browserExecution: "requires_approved_profile",
    artistReview: "pending",
  };
}

export function verifyDemo(packet: ReturnType<typeof runDemo>) {
  try {
    if (
      !packet.replays.every(({ outcome }) => outcome === "pass") ||
      packet.replays.length !== 2 ||
      !packet.edit.lockedCentre ||
      !packet.edit.undoRestored
    )
      return false;
    const expected = runDemo({ fixture: packet.fixture, preset: packet.preset, seed: packet.seed });
    return (
      structuredDigest("creative-demo/v1/packet", packet) ===
      structuredDigest("creative-demo/v1/packet", expected)
    );
  } catch {
    return false;
  }
}
