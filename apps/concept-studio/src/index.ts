import { ArtDialogue } from "../../art-dialogue/src/history.ts";
import { type VoiceInput } from "../../voice-input/src/voice.ts";
import { decodePng, encodePng } from "../../../bench/browser/src/png.ts";
import { decodeGlb, encodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { surface, type Instance } from "../../../bench/procedural-3d/src/mesh.ts";
import { renderStudy, verifyStudy } from "../../../labs/dimensional-studies/src/index.ts";
import {
  approveBrief,
  semanticControls,
  type CreativeBrief,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { sha256, canonicalize, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { type PlanRequest } from "../../../packages/art-output-plans/src/plan.ts";
import {
  buildWorkflow,
  outputFor,
  type WorkflowRequest,
} from "../../../packages/art-output-plans/src/workflow.ts";
import {
  compileProject,
  reconcileSource,
  TARGETS,
} from "../../../packages/creative-compiler/src/compiler.ts";
import {
  programDigest,
  type VisualProgram,
  type VisualNode,
} from "../../../packages/visual-program/src/program.ts";
import { frameGeometry, rasterReference } from "../../../packages/visual-program/src/reference.ts";
import {
  alternatives,
  selectDirection,
  type Selection,
} from "../../../research/art-direction/src/direction.ts";
import { evidenceDigest } from "../../../evaluation/protocol/src/evidence.ts";
import { encodeLoop, inspectLoop } from "./video.ts";

export const FOLD_BRIEF =
  "three blue forms circle an empty centre; folded paper; keep the centre fixed; use no red; slowly unfold; make a six-second loop";
export const SENSOR_BRIEF =
  "three blue forms circle an empty centre; keep the centre fixed; use no red; make a six-second loop";
export const SYNTHETIC_SENSOR = Object.freeze([1, 3, 5, 3, 1, 2, 4, 2]);
type Direction = Selection["direction"]["structure"]["id"];
const programSeed = { minimum: 0, maximum: 0xffffffff };
const CAMERA = { target: [0, 0, 0], position: [0, 2.4, 5.2], kind: "orthographic" } as const;
export const FIXTURE_RIGHTS = structuredDigest("concept-studio/v1/fixture-grant", {
  purpose: "offline-original-fixture",
});
const media = [
  ["code", "editable_code"],
  ["svg", "editable_vector"],
  ["raster", "procedural_still"],
  ["scene3d", "editable_scene"],
  ["video", "procedural_video"],
] as const;

export function studioWorkflow(
  seed: number,
  audiovisual?: WorkflowRequest["audiovisual"],
): WorkflowRequest {
  const outputs: PlanRequest[] = media.map(([medium, method]) => ({
    medium,
    method,
    width: 80,
    height: 80,
    camera: "front",
    targetVersion: 1,
    requestedBudgetMs: 10000,
    rightsDigest: FIXTURE_RIGHTS,
    framesPerSecond: 12,
    frameAtMs: medium === "svg" || medium === "raster" ? 0 : null,
  }));
  return { version: 1, seed, outputs, ...(audiovisual === undefined ? {} : { audiovisual }) };
}

export function draft(text: string, language = "en") {
  return parseBrief(text, language);
}

export function draftFromVoice(voice: VoiceInput, transcriptRevision: number) {
  const input = voice.accept(transcriptRevision);
  return parseBrief(input.text, input.language, input.mode, input.corrected);
}

/** Reviewed speech is kept as a digest-bearing brief. It receives no ASR qualification here. */
export function start(brief: CreativeBrief, direction: Direction, seed: number) {
  const approved = approveBrief(brief, brief.revision);
  if (!Number.isSafeInteger(seed) || seed < programSeed.minimum || seed > programSeed.maximum)
    throw new Error("studio-seed");
  const choice = selectDirection(approved, direction);
  return new ArtDialogue(choice, seed, [
    {
      id: "motion-region",
      generated: choice.digest,
      current: choice.digest,
      controls: ["outerSpeed"],
    },
  ]);
}

export function compare(brief: CreativeBrief) {
  return alternatives(approveBrief(brief, brief.revision));
}

export function plan(dialogue: ArtDialogue) {
  return planSelection(dialogue.snapshot.selection, dialogue.snapshot.seed);
}

function planSelection(selection: Selection, seed: number) {
  const controls = semanticControls(selection.approved.brief);
  if (
    controls.subjectCount !== 3 ||
    controls.centreEmpty !== true ||
    controls.centreFixed !== true ||
    !Array.isArray(controls.palette) ||
    controls.palette.join() !== "blue" ||
    controls.durationMs !== 6000 ||
    (controls.frameRate !== undefined && controls.frameRate !== 12) ||
    (controls.geometry !== undefined && controls.geometry !== "folded_surface") ||
    (controls.motion !== undefined && controls.motion !== "unfold") ||
    (controls.composition !== undefined && controls.composition !== "orbit") ||
    (controls.material !== undefined && controls.material !== "paper") ||
    (controls.roughnessPercent !== undefined && controls.roughnessPercent !== 85) ||
    (controls.opacityPercent !== undefined && controls.opacityPercent !== 100) ||
    (controls.interaction !== undefined && controls.interaction !== "none") ||
    (controls.target !== undefined && controls.target !== "canvas") ||
    (controls.aspect !== undefined && controls.aspect !== "1:1") ||
    controls.flashing === true ||
    controls.startStill === false ||
    controls.loop === false
  )
    return {
      status: "refused",
      reason: "unsupported-brief",
      next: "Use the three-form fixture at 12 fps.",
    } as const;
  const speed = typeof controls.outerSpeed === "number" ? controls.outerSpeed : 100;
  if (speed !== 100 && speed !== 50)
    return {
      status: "refused",
      reason: "loop-rate-unsupported",
      next: "Keep one or two cycles in six seconds.",
    } as const;
  let workflow;
  try {
    workflow = buildWorkflow(selection, studioWorkflow(seed));
  } catch {
    return {
      status: "refused",
      reason: "unsupported-output-plans",
      next: "Review the medium, dimensions and budget locks.",
    } as const;
  }
  const video = outputFor(workflow, "video");
  return {
    status: "planned",
    seed,
    palette: ["#6eb6f5", "#2870c0", "#a9d8fc"],
    count: 3,
    direction: selection.direction.structure.id,
    camera: CAMERA,
    speed,
    fps: 12,
    frames: video.frameCount ?? 72,
    durationMs: 6000,
    selection: selection.digest,
    workflow,
    budget: { pixels: 80 * 80 * 72, maxVideoBytes: 1400000 },
    browser: "missing",
  } as const;
}

function placement(settings: StudioPlan, index: number) {
  const subject = outputFor(settings.workflow, "code").anchors.subjects[index];
  if (!subject) throw new Error("missing-subject");
  const { xMilli, yMilli } = subject.transform;
  const heading = Math.atan2(yMilli, xMilli) + ((settings.seed % 12) * Math.PI) / 180;
  return { subject, heading, x: 25 * Math.cos(heading), y: 25 * Math.sin(heading) };
}

function folds(settings: Extract<ReturnType<typeof plan>, { status: "planned" }>): VisualProgram {
  const node = (
    id: string,
    op: VisualNode["op"],
    inputs: readonly string[],
    args: VisualNode["args"],
  ): VisualNode => ({ id, op, inputs, args, stream: null });
  const angleDegrees = (angle: number) => ((angle + 180) % 360) - 180;
  const nodes: VisualNode[] = [];
  const layers: string[] = [];
  for (let i = 0; i < settings.count; i++) {
    const { subject, heading, x, y } = placement(settings, i);
    const source = subject.id,
      placed = `place-${i}`,
      movement = `move-${i}`,
      layer = `blue-${i}`;
    if (settings.direction === "point-field") {
      nodes.push({ ...node(source, "scatter", [], [22, 0.18, 3]), stream: `${subject.id}-points` });
    } else if (settings.direction === "flow-lines") {
      nodes.push({ ...node(source, "flow", [], [3, 6, 2]), stream: `${subject.id}-currents` });
    } else {
      nodes.push(node(source, "stroke", [], [22, 0.58, 4]));
    }
    nodes.push(
      node(
        placed,
        "transform",
        [source],
        [
          x,
          y,
          settings.direction === "flow-lines" ? 0.24 : 0.38,
          angleDegrees((heading * 180) / Math.PI + 85 + 360),
        ],
      ),
    );
    nodes.push(node(movement, "animate", [placed], [4, { control: "cycles" }, 90]));
    nodes.push(node(layer, "material", [movement], [i, 1, 1]));
    layers.push(layer);
  }
  nodes.push(node("layers", "blend", layers, []), node("result", "output", ["layers"], []));
  return {
    version: 1,
    width: 80,
    height: 80,
    frames: settings.frames,
    fps: settings.fps,
    seed: settings.seed,
    background: "#0d2136",
    palette: settings.palette,
    controls: [
      {
        name: "cycles",
        unit: "ratio",
        minimum: 1,
        maximum: 2,
        value: settings.speed / 50,
        locked: false,
      },
    ],
    nodes,
    output: "result",
  };
}

export function revise(dialogue: ArtDialogue, operation: string) {
  if (operation !== "only slow the unfolding") throw new Error("unsupported-edit");
  const proposal = dialogue.propose("slow the outer layers", dialogue.view());
  dialogue.accept(proposal);
  return proposal.changed.map(({ field }) => field);
}

type StudioPlan = Extract<ReturnType<typeof plan>, { status: "planned" }>;

function compileArtifacts(settings: StudioPlan, program: VisualProgram) {
  const compiled = compileProject(program, { target: "canvas", revision: TARGETS.canvas });
  const vector = compileProject(program, { target: "svg", revision: TARGETS.svg, frame: 0 });
  if (compiled.status !== "compiled" || vector.status !== "compiled")
    throw new Error("compilation");
  const flat = vector.files[vector.entrypoint];
  if (!flat) throw new Error("vector-missing");
  const lines = flat.trimEnd().split("\n");
  const circles = lines.slice(2, -1);
  const { layers } = frameGeometry(program, 0);
  let mark = 0;
  const subjects = outputFor(settings.workflow, "svg").anchors.subjects;
  const groups = subjects.map(({ id }, index) => {
    const count = layers.get(`blue-${index}`)?.length;
    if (!count) throw new Error("vector-layer-count");
    const group = [`<g id="${id}">`, ...circles.slice(mark, mark + count), "</g>"].join("\n");
    mark += count;
    return group;
  });
  if (mark !== circles.length) throw new Error("vector-layer-count");
  const still = [...lines.slice(0, 2), ...groups, "</svg>"].join("\n");
  const sheet = { size: 0.36, lift: 0.12, subdivisions: 6, seed: settings.seed };
  const mesh = surface(sheet.size, sheet.lift, sheet.subdivisions, sheet.seed);
  const linear = (hex: string) => {
    const srgb = Number.parseInt(hex, 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const instances: Instance[] = outputFor(settings.workflow, "scene3d").anchors.subjects.map(
    ({ id }, index) => {
      const { x, y } = placement(settings, index);
      const colour = settings.palette[index];
      if (!colour) throw new Error("missing-subject-colour");
      return {
        id,
        mesh,
        offset: [x / 40, 0, y / 40],
        material: {
          rgba: [
            linear(colour.slice(1, 3)),
            linear(colour.slice(3, 5)),
            linear(colour.slice(5, 7)),
            1,
          ],
          roughness: 0.85,
          metallic: 0,
          colorSpace: "linear-srgb",
        },
      };
    },
  );
  const glb = encodeGlb(instances, true);
  const scene = canonicalize({
    schema: "generatedart.turntable-scene-fixture/v1",
    mesh: glb.digest,
    subjects: instances.map(({ id, offset }) => ({ id, offset })),
    sheet,
    camera: settings.camera,
    palette: settings.palette,
    keyframes: Array.from({ length: 12 }, (_, frame) => ({
      angle: frame * 30,
      timeMs: 500 * frame,
    })),
  });
  return { source: compiled.files, still, scene, mesh: glb.bytes };
}

function studioReceipt(
  settings: StudioPlan,
  program: VisualProgram,
  artifacts: ReturnType<typeof compileArtifacts> & { video: Buffer; raster: Uint8Array },
  frames: readonly Uint8Array[],
) {
  const payload = {
    schema: "generatedart.concept-studio/v1",
    evidenceClass: "synthetic",
    plan: evidenceDigest(settings),
    workflow: settings.workflow.digest,
    graph: programDigest(program),
    source: evidenceDigest(artifacts.source),
    still: sha256(artifacts.still),
    scene: sha256(artifacts.scene),
    mesh: sha256(artifacts.mesh),
    raster: sha256(artifacts.raster),
    video: sha256(artifacts.video),
    referenceFrames: frames.map((rgba) => sha256(rgba)),
    browser: "missing",
    speech: "unqualified",
    sceneExecution: "mesh-reopened",
  } as const;
  return { ...payload, digest: evidenceDigest(payload) };
}

export function render(dialogue: ArtDialogue, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { selection, seed } = dialogue.snapshot;
  const settings = planSelection(selection, seed);
  if (settings.status === "refused") return settings;
  const program = folds(settings);
  const { source, still, scene, mesh } = compileArtifacts(settings, program);
  const draw = Array.from({ length: program.frames }, (_, i) => {
    signal?.throwIfAborted();
    return rasterReference(program, i);
  });
  const firstFrame = draw[0];
  if (firstFrame === undefined) throw new Error("missing-still-frame");
  const raster = encodePng(firstFrame);
  const centreEmpty = draw.every(({ rgba }) => {
    const offset = (40 * 80 + 40) * 4;
    return rgba[offset] === 13 && rgba[offset + 1] === 33 && rgba[offset + 2] === 54;
  });
  if (!centreEmpty) throw new Error("centre-lock");
  const video = encodeLoop(draw.map(({ rgba }) => rgba));
  if (video.length > settings.budget.maxVideoBytes) throw new Error("video-budget");
  return {
    status: "rendered",
    source,
    settings,
    still,
    scene,
    mesh,
    raster,
    video,
    program,
    approval: selection,
    receipt: studioReceipt(
      settings,
      program,
      { source, still, scene, mesh, video, raster },
      draw.map(({ rgba }) => rgba),
    ),
  } as const;
}

export type Bundle = Extract<ReturnType<typeof render>, { status: "rendered" }>;
export function verify(bundle: Bundle) {
  try {
    const { receipt, still, scene, mesh, raster, video, program, source, settings, approval } =
      bundle;
    const { digest, ...body } = receipt;
    const reviewed = planSelection(approval, settings.seed);
    if (
      reviewed.status !== "planned" ||
      evidenceDigest(reviewed) !== evidenceDigest(settings) ||
      digest !== evidenceDigest(body) ||
      receipt.plan !== evidenceDigest(settings) ||
      receipt.still !== sha256(still) ||
      receipt.scene !== sha256(scene) ||
      receipt.mesh !== sha256(mesh) ||
      receipt.raster !== sha256(raster) ||
      receipt.video !== sha256(video) ||
      receipt.graph !== programDigest(program) ||
      receipt.source !== evidenceDigest(source) ||
      programDigest(folds(settings)) !== receipt.graph
    )
      return false;
    const loop = inspectLoop(video);
    if (!loop || loop.frames !== program.frames) return false;
    const replay = compileArtifacts(settings, program);
    const decodedMesh = decodeGlb(mesh);
    if (
      replay.still !== still ||
      replay.scene !== scene ||
      !replay.mesh.equals(mesh) ||
      decodedMesh.instances.some(({ id }, index) => id !== settings.workflow.subjectIds[index]) ||
      decodedMesh.instances.length !== settings.workflow.subjectIds.length ||
      evidenceDigest(replay.source) !== receipt.source
    )
      return false;
    const frames = Array.from(
      { length: program.frames },
      (_, frame) => rasterReference(program, frame).rgba,
    );
    const replayVideo = encodeLoop(frames);
    const reopened = decodePng(raster);
    const initialPixels = frames[0];
    if (
      initialPixels === undefined ||
      reopened.width !== program.width ||
      reopened.height !== program.height ||
      !Buffer.from(reopened.rgba).equals(initialPixels)
    )
      return false;
    const regenerated = studioReceipt(
      settings,
      program,
      { ...replay, video: replayVideo, raster },
      frames,
    );
    return (
      frames.every((rgba) => {
        const centre = rgba.subarray((40 * 80 + 40) * 4, (40 * 80 + 40) * 4 + 3);
        return centre[0] === 13 && centre[1] === 33 && centre[2] === 54;
      }) &&
      replayVideo.equals(video) &&
      regenerated.digest === receipt.digest
    );
  } catch {
    return false;
  }
}

/** Reviewable source merge. The merged artist files are never executed by the fixture renderer. */
export function reconcileStudioCode(
  before: Bundle,
  edited: Readonly<Record<string, string>>,
  after: Bundle,
) {
  if (
    !verify(before) ||
    !verify(after) ||
    before.program.seed !== after.program.seed ||
    before.approval.approved.brief.source.digest !== after.approval.approved.brief.source.digest
  )
    throw new Error("invalid_studio_lineage");
  if (
    Object.entries(edited).some(
      ([path, text]) => !Object.hasOwn(before.source, path) || text.length > 128_000,
    )
  )
    throw new Error("invalid_manual_source");
  const base = compileProject(before.program, { target: "canvas", revision: TARGETS.canvas });
  const next = compileProject(after.program, { target: "canvas", revision: TARGETS.canvas });
  if (base.status !== "compiled" || next.status !== "compiled") throw new Error("compilation");
  return reconcileSource(base, { ...before.source, ...edited }, next);
}

export class RetainedSelection {
  #selected: string | null = null;
  choose(bundle: Bundle, confirmedDigest: string) {
    if (confirmedDigest !== bundle.receipt.digest || !verify(bundle)) return false;
    this.#selected = confirmedDigest;
    return true;
  }
  get selection() {
    return this.#selected;
  }
  forget() {
    this.#selected = null;
  }
}

export function sensorStudy() {
  const seed = SYNTHETIC_SENSOR.reduce((sum, value, i) => sum + value * (i + 1), 0);
  const result = renderStudy("ink", seed);
  return {
    verified: verifyStudy(result),
    mapping: "indexed sum to phase seed",
    source: "synthetic-wave",
    receipt: result.receipt,
  };
}
