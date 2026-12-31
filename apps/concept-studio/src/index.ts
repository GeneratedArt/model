import { ArtDialogue } from "../../art-dialogue/src/history.ts";
import { makeScene } from "../../../labs/procedural-authoring/src/scene.ts";
import { renderStudy, verifyStudy } from "../../../labs/dimensional-studies/src/index.ts";
import {
  approveBrief,
  semanticControls,
  type CreativeBrief,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { sha256, canonicalize } from "../../../packages/contracts/src/index.ts";
import { compileProject, TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import {
  programDigest,
  type VisualProgram,
  type VisualNode,
} from "../../../packages/visual-program/src/program.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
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

export function draft(text: string, language = "en") {
  return parseBrief(text, language);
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
  const { selection, seed } = dialogue.snapshot;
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
    (controls.motion !== undefined && controls.motion !== "unfold")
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
  return {
    status: "planned",
    seed,
    palette: ["#6eb6f5", "#2870c0", "#a9d8fc"],
    count: 3,
    direction: selection.direction.structure.id,
    camera: CAMERA,
    speed,
    fps: 12,
    frames: 72,
    durationMs: 6000,
    selection: selection.digest,
    budget: { pixels: 80 * 80 * 72, maxVideoBytes: 1400000 },
    browser: "missing",
  } as const;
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
    const angle = 120 * i + (settings.seed % 12);
    const rad = (angle * Math.PI) / 180;
    const source = `form-${i}`,
      placement = `place-${i}`,
      movement = `move-${i}`,
      layer = `blue-${i}`;
    const sweep = settings.direction === "point-field" ? 0.1 : 0.58;
    nodes.push(node(source, "stroke", [], [22, sweep, 4]));
    nodes.push(
      node(
        placement,
        "transform",
        [source],
        [25 * Math.cos(rad), 25 * Math.sin(rad), 0.38, angleDegrees(angle + 85)],
      ),
    );
    nodes.push(
      node(movement, "animate", [placement], [4, { control: "cycles" }, angleDegrees(i * 120)]),
    );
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
  if (circles.length !== settings.count * 22) throw new Error("vector-layer-count");
  const still = [
    ...lines.slice(0, 2),
    ...Array.from({ length: settings.count }, (_, i) =>
      [`<g id="form-${i}">`, ...circles.slice(i * 22, (i + 1) * 22), "</g>"].join("\n"),
    ),
    "</svg>",
  ].join("\n");
  const stage = makeScene({
    version: 1,
    form: "ring",
    count: 3,
    spacing: 1,
    scale: 0.6,
    time: 0,
    material: "paper",
  });
  const scene = canonicalize({
    schema: "generatedart.turntable-scene-fixture/v1",
    scene: stage,
    camera: settings.camera,
    palette: settings.palette,
    keyframes: Array.from({ length: 12 }, (_, frame) => ({
      angle: frame * 30,
      timeMs: 500 * frame,
    })),
  });
  return { source: compiled.files, still, scene };
}

function studioReceipt(
  settings: StudioPlan,
  program: VisualProgram,
  artifacts: ReturnType<typeof compileArtifacts> & { video: Buffer },
  frames: readonly Uint8Array[],
) {
  const payload = {
    schema: "generatedart.concept-studio/v1",
    evidenceClass: "synthetic",
    plan: evidenceDigest(settings),
    graph: programDigest(program),
    source: evidenceDigest(artifacts.source),
    still: sha256(artifacts.still),
    scene: sha256(artifacts.scene),
    video: sha256(artifacts.video),
    referenceFrames: frames.map((rgba) => sha256(rgba)),
    browser: "missing",
    speech: "unqualified",
    sceneExecution: "contract-only",
  } as const;
  return { ...payload, digest: evidenceDigest(payload) };
}

export function render(dialogue: ArtDialogue) {
  const settings = plan(dialogue);
  if (settings.status === "refused") return settings;
  const program = folds(settings);
  const { source, still, scene } = compileArtifacts(settings, program);
  const draw = Array.from({ length: program.frames }, (_, i) => rasterReference(program, i));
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
    video,
    program,
    receipt: studioReceipt(
      settings,
      program,
      { source, still, scene, video },
      draw.map(({ rgba }) => rgba),
    ),
  } as const;
}

type Bundle = Extract<ReturnType<typeof render>, { status: "rendered" }>;
export function verify(bundle: Bundle) {
  const { receipt, still, scene, video, program, source, settings } = bundle;
  const { digest, ...body } = receipt;
  try {
    if (
      digest !== evidenceDigest(body) ||
      receipt.plan !== evidenceDigest(settings) ||
      receipt.still !== sha256(still) ||
      receipt.scene !== sha256(scene) ||
      receipt.video !== sha256(video) ||
      receipt.graph !== programDigest(program) ||
      receipt.source !== evidenceDigest(source) ||
      programDigest(folds(settings)) !== receipt.graph
    )
      return false;
    const loop = inspectLoop(video);
    if (!loop || loop.frames !== program.frames) return false;
    const replay = compileArtifacts(settings, program);
    if (
      replay.still !== still ||
      replay.scene !== scene ||
      evidenceDigest(replay.source) !== receipt.source
    )
      return false;
    const frames = Array.from(
      { length: program.frames },
      (_, frame) => rasterReference(program, frame).rgba,
    );
    const replayVideo = encodeLoop(frames);
    const regenerated = studioReceipt(settings, program, { ...replay, video: replayVideo }, frames);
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
