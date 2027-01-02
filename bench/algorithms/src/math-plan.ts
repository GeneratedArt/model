import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { buildPlan, type PlanRequest } from "../../../packages/art-output-plans/src/plan.ts";
import { requireSelection, type Selection } from "../../../research/art-direction/src/direction.ts";
import { sceneFromBrief, spatialWords } from "../../../labs/concept-scenes/src/scene.ts";
import { PROFILES } from "../../../labs/architectural-forms/src/profiles.ts";

type Goal =
  | "escape"
  | "recursive"
  | "chaos"
  | "trace"
  | "section"
  | "link"
  | "interference"
  | "tiling"
  | "curved-ornament"
  | "growth"
  | "advection"
  | "volume"
  | "architecture"
  | "arrangement";
type NumberRule = readonly [
  minimum: number,
  maximum: number,
  initial: number,
  effect: "state" | "display",
  whole?: true,
];
type Size = readonly [width: number, height: number];
interface Method {
  readonly goals: readonly Goal[];
  readonly medium: "raster" | "svg" | "scene3d";
  readonly size: Size;
  readonly spatial: 1 | 2 | 3 | 4;
  readonly engine: "python" | "typescript";
  readonly interpretation:
    "mathematical" | "classical-quantum-walk-simulation" | "fictional-spatial-study";
  readonly controls: Readonly<Record<string, NumberRule>>;
  readonly variant?: { readonly options: readonly string[]; readonly initial: string };
}

export const MATH_METHODS = {
  "julia-orbit": {
    goals: ["escape"],
    medium: "raster",
    size: [270, 192],
    spatial: 2,
    engine: "python",
    interpretation: "mathematical",
    controls: {
      zoom: [0.5, 800, 1, "state"],
      trap_x: [-1, 1, 0.24, "state"],
      relief: [0, 1, 0.7, "display"],
    },
  },
  "quaternion-fractal": {
    goals: ["escape", "section"],
    medium: "raster",
    size: [144, 36],
    spatial: 4,
    engine: "python",
    interpretation: "mathematical",
    controls: {
      slice_phase: [-2 * Math.PI, 2 * Math.PI, 0, "state"],
      relief: [0, 1, 0.7, "display"],
    },
  },
  "recursive-lantern": {
    goals: ["recursive"],
    medium: "svg",
    size: [360, 320],
    spatial: 2,
    engine: "python",
    interpretation: "mathematical",
    controls: { mosaic_scale: [0.5, 1.2, 0.9, "state"] },
  },
  "flame-exposure": {
    goals: ["chaos"],
    medium: "raster",
    size: [360, 240],
    spatial: 2,
    engine: "python",
    interpretation: "mathematical",
    controls: { crop: [0.65, 1.6, 1, "state"], exposure: [0.1, 3, 1.25, "display"] },
  },
  "attractor-ribbon": {
    goals: ["chaos", "trace"],
    medium: "svg",
    size: [720, 365],
    spatial: 3,
    engine: "python",
    interpretation: "mathematical",
    controls: {
      ribbon_width: [0.1, 3, 0.8, "display"],
      camera: [-Math.PI, Math.PI, 0.4, "display"],
    },
  },
  "four-space-section": {
    goals: ["section"],
    medium: "scene3d",
    size: [384, 192],
    spatial: 4,
    engine: "typescript",
    interpretation: "mathematical",
    controls: {
      angle_xy: [-Math.PI, Math.PI, 0.23, "state"],
      angle_zw: [-Math.PI, Math.PI, -0.21, "state"],
      offset: [-0.38, 0.38, 0.08, "state"],
    },
    variant: { options: ["tesseract", "simplex"], initial: "tesseract" },
  },
  "hopf-bundle": {
    goals: ["link", "trace"],
    medium: "svg",
    size: [384, 192],
    spatial: 4,
    engine: "typescript",
    interpretation: "mathematical",
    controls: {
      phase: [-Math.PI, Math.PI, 0.32, "state"],
      width: [0.01, 0.15, 0.065, "display"],
      twist: [-4, 4, 1, "display", true],
    },
  },
  "quantum-walk": {
    goals: ["interference"],
    medium: "svg",
    size: [1169, 225],
    spatial: 1,
    engine: "python",
    interpretation: "classical-quantum-walk-simulation",
    controls: {
      coin_angle: [0, Math.PI / 2, Math.PI / 4, "state"],
      coin_phase: [-Math.PI, Math.PI, 0, "state"],
    },
  },
  "nonperiodic-floors": {
    goals: ["tiling", "curved-ornament"],
    medium: "svg",
    size: [925, 320],
    spatial: 2,
    engine: "python",
    interpretation: "mathematical",
    controls: { window_drift: [-0.35, 0.35, 0, "state"], mosaic_scale: [0.5, 1.2, 0.9, "display"] },
  },
  "reaction-pigment": {
    goals: ["growth", "advection"],
    medium: "raster",
    size: [768, 144],
    spatial: 2,
    engine: "python",
    interpretation: "mathematical",
    controls: { frame: [0, 144, 32, "state", true], feed: [0.025, 0.052, 0.0367, "state"] },
  },
  "moving-density": {
    goals: ["volume"],
    medium: "raster",
    size: [120, 80],
    spatial: 3,
    engine: "typescript",
    interpretation: "mathematical",
    controls: {
      tick: [0, 95, 17, "state", true],
      density: [0.1, 5, 1.65, "state"],
      gain: [0.2, 5, 2.45, "display"],
    },
  },
  pavilion: {
    goals: ["architecture"],
    medium: "scene3d",
    size: [64, 64],
    spatial: 3,
    engine: "typescript",
    interpretation: "fictional-spatial-study",
    controls: {
      bays: [2, 5, 3, "state", true],
      openness: [0, 1, 0.52, "state"],
      light: [0, 1, 0.62, "state"],
      wind: [-1, 1, 0, "state"],
    },
    variant: { options: Object.keys(PROFILES), initial: "shoin" },
  },
  "semantic-scene": {
    goals: ["arrangement"],
    medium: "scene3d",
    size: [64, 64],
    spatial: 3,
    engine: "typescript",
    interpretation: "fictional-spatial-study",
    controls: {},
  },
} as const satisfies Record<string, Method>;

export type MathMethod = keyof typeof MATH_METHODS;
const methodNames = Object.keys(MATH_METHODS) as MathMethod[];
const goalNames = new Set<Goal>(
  methodNames.flatMap((id) => MATH_METHODS[id].goals as readonly Goal[]),
);
const seeded = new Set<MathMethod>(["flame-exposure", "reaction-pigment", "quantum-walk"]);

type SceneInput = { readonly words: string; readonly scale: Parameters<typeof sceneFromBrief>[2] };
export interface MappedSample {
  readonly sourceDigest: string;
  readonly sample: number;
  readonly unit: "normalized";
  readonly purpose: "artwork-transform";
  readonly value: number;
}
export interface MathRequest {
  readonly version: 1;
  readonly method: MathMethod;
  readonly goals: readonly Goal[];
  readonly output: PlanRequest;
  readonly variant?: string;
  readonly controls?: Readonly<Record<string, number>>;
  readonly scene?: SceneInput;
  readonly binding?: { readonly control: string; readonly sample: MappedSample };
  readonly acceptedLosses?: readonly string[];
}
type AuthorizeSource = (sample: MappedSample) => boolean;
const id = /^sha256:[a-f0-9]{64}$/u;
const closed = (value: unknown, keys: readonly string[]) =>
  isPlainObject(value) && Object.keys(value).every((key) => keys.includes(key));
const within = (value: unknown, [min, max, , , whole]: NumberRule): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max &&
  (whole !== true || Number.isSafeInteger(value));

function optionsFor(method: MathMethod) {
  return MATH_METHODS[method] as Method;
}

function checkGoals(goals: readonly Goal[]) {
  if (
    !Array.isArray(goals) ||
    goals.length < 1 ||
    goals.length > 3 ||
    new Set(goals).size !== goals.length ||
    goals.some((goal: unknown) => typeof goal !== "string" || !goalNames.has(goal as Goal))
  )
    throw new Error("invalid_mathematical_goals");
}

const commonFields = new Set([
  "intention",
  "atmosphere",
  "emotionalIntent",
  "deliverables",
  "widthPx",
  "heightPx",
  "aspect",
  "budgetMs",
  "viewpoint",
  "dimensions",
]);
const INK = {
  blue: [72, 131, 244],
  green: [71, 208, 147],
  red: [244, 79, 87],
  white: [234, 237, 241],
  black: [37, 39, 43],
  gold: [236, 187, 56],
  violet: [170, 105, 229],
  orange: [238, 139, 55],
} as const;
type Ink = keyof typeof INK;

function canPaint(method: MathMethod) {
  return optionsFor(method).engine === "python" && method !== "quantum-walk";
}

function monochrome(palette: unknown, excludes: unknown) {
  const preferred = Array.isArray(palette) ? palette : [];
  const denied = Array.isArray(excludes) ? excludes : [];
  const choice: unknown =
    preferred[0] ?? (Object.keys(INK) as Ink[]).find((key) => !denied.includes(key));
  if (typeof choice !== "string" || !Object.hasOwn(INK, choice) || denied.includes(choice))
    return null;
  const rgb = INK[choice as Ink];
  return {
    role: choice,
    stops: [0.19, 0.37, 0.57, 0.79, 1].map((gain) =>
      rgb.map((channel) => Math.round(channel * gain)),
    ),
  };
}

const sceneFields = new Set([
  "subjectCount",
  "centreEmpty",
  "palette",
  "excludedColours",
  "opacityPercent",
]);

function compatibility(
  method: MathMethod,
  goals: readonly Goal[],
  output: PlanRequest,
  base: ReturnType<typeof buildPlan>,
) {
  const descriptor = optionsFor(method);
  const reasons = [];
  if (!goals.every((goal) => descriptor.goals.includes(goal)))
    reasons.push("different_mathematical_goal");
  if (
    output.medium !== descriptor.medium ||
    (descriptor.medium === "raster" && output.method !== "procedural_still")
  )
    reasons.push("incompatible_medium");
  if (descriptor.size[0] !== output.width || descriptor.size[1] !== output.height)
    reasons.push("fixed_fixture_size");
  if ((descriptor.medium === "scene3d" ? "orbit" : "front") !== output.camera)
    reasons.push("fixture_view_unavailable");
  if (base.unresolved.length) reasons.push(...base.unresolved);
  if (base.losses.includes("letterboxed_to_preserve_aspect"))
    reasons.push("fixture_cannot_fit_locked_aspect");
  if (output.frameAtMs !== null && output.frameAtMs !== 0) reasons.push("use_study_tick_control");
  const controls = base.anchors.controls;
  if (
    controls.interaction !== undefined &&
    controls.interaction !== "none" &&
    !(controls.interaction === "navigate" && descriptor.medium === "scene3d")
  )
    reasons.push("unsupported_interaction");
  if (controls.motion !== undefined && controls.motion !== "still") reasons.push("static_study");
  if (controls.dimensions === 3 && descriptor.spatial === 2)
    reasons.push("incompatible_spatial_constraint");
  if (controls.dimensions === 2 && descriptor.medium === "scene3d")
    reasons.push("incompatible_spatial_constraint");
  if (controls.flashing === true) reasons.push("static_study");
  const painted = canPaint(method);
  if (
    painted &&
    ((Array.isArray(controls.palette) && controls.palette.length > 1) ||
      !monochrome(controls.palette, controls.excludedColours))
  )
    reasons.push("unsupported_palette_constraints");
  for (const field of Object.keys(controls)) {
    if (
      commonFields.has(field) ||
      ["interaction", "motion", "flashing"].includes(field) ||
      (method === "semantic-scene" && sceneFields.has(field)) ||
      (painted && ["palette", "excludedColours"].includes(field))
    )
      continue;
    reasons.push(`unsupported_brief_field/${field}`);
  }
  return reasons;
}

/** Recommend existing executable studies against the approved structured output plan. */
export function selectMathMethods(
  selection: Selection,
  goals: readonly Goal[],
  output: PlanRequest,
) {
  checkGoals(goals);
  const base = buildPlan(selection, output);
  const methods = methodNames.map((id) => ({
    id,
    ...optionsFor(id),
    reasons: compatibility(id, goals, output, base),
  }));
  return {
    output: base.digest,
    choices: methods.filter(({ reasons }) => !reasons.length),
    rejected: methods.filter(({ reasons }) => reasons.length),
  };
}

export function planMathStudy(
  selection: Selection,
  request: MathRequest,
  authorizeSource?: AuthorizeSource,
) {
  if (
    !closed(request, [
      "version",
      "method",
      "goals",
      "output",
      "variant",
      "controls",
      "scene",
      "binding",
      "acceptedLosses",
    ]) ||
    (request.version as unknown) !== 1 ||
    !Object.hasOwn(MATH_METHODS, request.method) ||
    !isPlainObject(request.output) ||
    !Number.isSafeInteger(request.output.seed)
  )
    throw new Error("invalid_math_study");
  const checked = requireSelection(selection);
  const {
    method,
    goals,
    output,
    controls = {},
    scene,
    binding,
    acceptedLosses = [],
  } = structuredClone(request);
  const base = buildPlan(checked, output);
  checkGoals(goals);
  const incompatible = compatibility(method, goals, output, base);
  if (incompatible.length) throw new Error(incompatible.join(","));
  const spec = optionsFor(method);
  if (
    !closed(controls, Object.keys(spec.controls)) ||
    (scene !== undefined) !== (method === "semantic-scene")
  )
    throw new Error("unsupported_study_control");
  const variant = request.variant ?? spec.variant?.initial ?? null;
  if (variant !== null && !spec.variant?.options.includes(variant))
    throw new Error("unsupported_study_variant");
  const values: Record<string, number> = {};
  const authored: string[] = [];
  for (const [key, rule] of Object.entries(spec.controls)) {
    const value = controls[key] ?? rule[2];
    if (!within(value, rule)) throw new Error(`invalid_study_control/${key}`);
    if (Object.hasOwn(controls, key)) authored.push(key);
    values[key] = value;
  }
  let source = null;
  if (binding !== undefined) {
    if (
      !closed(binding, ["control", "sample"]) ||
      typeof binding.control !== "string" ||
      !Object.hasOwn(spec.controls, binding.control) ||
      authored.includes(binding.control)
    )
      throw new Error("mapped_control_locked_or_unknown");
    const { control, sample } = binding;
    const rule = spec.controls[control];
    if (
      !rule ||
      !closed(sample, ["sourceDigest", "sample", "unit", "purpose", "value"]) ||
      typeof sample.sourceDigest !== "string" ||
      !id.test(sample.sourceDigest) ||
      !Number.isSafeInteger(sample.sample) ||
      sample.sample < 0 ||
      (sample.unit as unknown) !== "normalized" ||
      (sample.purpose as unknown) !== "artwork-transform" ||
      !within(sample.value, [0, 1, 0, "state"]) ||
      (authorizeSource?.(structuredClone(sample)) as unknown) !== true
    )
      throw new Error("unapproved_mapped_sample");
    const [min, max, , , whole] = rule;
    const mapped = min + sample.value * (max - min);
    values[control] = whole ? Math.round(mapped) : mapped;
    source = { control, digest: sample.sourceDigest, sample: sample.sample };
  }
  let sceneGraph = null;
  if (scene !== undefined) {
    if (
      !closed(scene, ["words", "scale"]) ||
      typeof scene.words !== "string" ||
      !closed(scene.scale, ["size", "spacing", "clearance", "anchorSize", "anchorYaw"]) ||
      !Array.isArray(scene.scale.size) ||
      (scene.scale.anchorSize !== undefined && !Array.isArray(scene.scale.anchorSize)) ||
      (Array.isArray(base.anchors.controls.palette) && base.anchors.controls.palette.length !== 1)
    )
      throw new Error("scene_inputs_need_review");
    const interpreted = sceneFromBrief(checked.approved, spatialWords(scene.words), scene.scale);
    if (
      interpreted.observations.violations.length ||
      (base.anchors.controls.centreEmpty === false && interpreted.scene.clear.length > 0)
    )
      throw new Error("scene_constraints_unresolved");
    sceneGraph = interpreted.scene;
    const { palette, excludedColours } = base.anchors.controls;
    const surface = sceneGraph.materials["surface"];
    if (Array.isArray(palette) && surface) {
      const [r, g, b] = surface.rgba;
      sceneGraph = {
        ...sceneGraph,
        materials: Object.fromEntries(
          Object.entries(sceneGraph.materials).map(([id, material]) => [
            id,
            { ...material, rgba: [r, g, b, material.rgba[3]] as const },
          ]),
        ),
      };
    } else if (Array.isArray(excludedColours) && Object.keys(sceneGraph.materials).length > 1) {
      throw new Error("auxiliary_scene_colours_need_review");
    }
  }
  const losses = [
    ...base.losses,
    ...(spec.medium === "scene3d"
      ? ["procedural_history_baked", "camera_and_lighting_kept_in_source"]
      : []),
    ...(method === "four-space-section"
      ? ["single_section_glb_omits_fourth_axis_and_rotation_tracks"]
      : []),
    ...(sceneGraph?.nodes.some(({ parent }) => parent !== null)
      ? ["parent_hierarchy_flattened_to_world_poses"]
      : []),
  ];
  if (
    !Array.isArray(acceptedLosses) ||
    new Set(acceptedLosses).size !== acceptedLosses.length ||
    acceptedLosses.some((loss: unknown) => typeof loss !== "string" || !losses.includes(loss)) ||
    losses.some((loss) => !acceptedLosses.includes(loss))
  )
    throw new Error(`review_study_losses/${losses.join(",")}`);
  const seed = output.seed ?? 0;
  const { palette, excludedColours } = base.anchors.controls;
  const paint =
    canPaint(method) && (palette !== undefined || excludedColours !== undefined)
      ? monochrome(palette, excludedColours)
      : null;
  const state = structuredDigest("math-art/v1/state", {
    method,
    variant,
    seed: seeded.has(method) ? seed : null,
    controls: Object.fromEntries(
      Object.entries(values).filter(([key]) => spec.controls[key]?.[3] === "state"),
    ),
    scene: sceneGraph,
  });
  const result = {
    version: 1 as const,
    method,
    goals: [...goals],
    base,
    variant,
    seed,
    state,
    spatialDimension: spec.spatial,
    interpretation: spec.interpretation,
    values,
    authored,
    source,
    scene: sceneGraph,
    paint,
    losses,
  };
  return { ...result, digest: structuredDigest("math-art/v1/plan", result) };
}

export type MathPlan = ReturnType<typeof planMathStudy>;
export type MathSourceAuthorization = AuthorizeSource;
