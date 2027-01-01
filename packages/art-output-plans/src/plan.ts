import { isPlainObject, structuredDigest } from "../../contracts/src/index.ts";
import { type Medium, semanticControls } from "../../../native/contracts/src/artist-brief/brief.ts";
import { type Selection, requireSelection } from "../../../research/art-direction/src/direction.ts";

const METHODS = {
  code: ["editable_code"],
  raster: ["procedural_still", "neural_raster"],
  svg: ["editable_vector"],
  scene3d: ["editable_scene"],
  video: ["procedural_video"],
} as const satisfies Record<Medium, readonly string[]>;
type Method = (typeof METHODS)[Medium][number];
type Camera = "top" | "front" | "orbit";
type Stage = "geometry" | "source" | "projection" | "render" | "encode" | "layout";
const ARTIFACTS: Record<Method, string> = {
  editable_code: "editable_program",
  procedural_still: "raster_still",
  neural_raster: "neural_bitmap",
  editable_vector: "editable_svg",
  editable_scene: "navigable_scene",
  procedural_video: "encoded_video",
};

function place(layout: string, index: number, count: number) {
  const phase = ((index + 0.5) / count) * 2 * Math.PI;
  if (layout === "orbit")
    return {
      xMilli: Math.round(300 * Math.cos(phase)),
      yMilli: Math.round(300 * Math.sin(phase)),
    };
  if (layout === "left_of_centre")
    return {
      xMilli: -300,
      yMilli: Math.round(500 * ((index + 0.5) / count - 0.5)),
    };
  const columns = Math.ceil(Math.sqrt(count));
  return {
    xMilli: Math.round((((index % columns) + 0.5) / columns - 0.5) * 700),
    yMilli: Math.round(((Math.floor(index / columns) + 0.5) / columns - 0.5) * 700),
  };
}

export interface PlanRequest {
  readonly medium: Medium;
  readonly method: Method;
  readonly targetVersion: 1;
  readonly camera: Camera;
  readonly width: number;
  readonly height: number;
  readonly frameAtMs: number | null;
  readonly framesPerSecond?: number;
  readonly seed?: number;
  readonly requestedBudgetMs: number;
  readonly rightsDigest: string;
}

const PLAN_KEYS: readonly (keyof PlanRequest)[] = [
  "medium",
  "method",
  "targetVersion",
  "camera",
  "width",
  "height",
  "frameAtMs",
  "framesPerSecond",
  "seed",
  "requestedBudgetMs",
  "rightsDigest",
];

export function buildPlan(selection: Selection, request: PlanRequest) {
  if (
    !isPlainObject(request) ||
    Object.keys(request).some((key) => !(PLAN_KEYS as readonly string[]).includes(key))
  )
    throw new Error("invalid_plan_input");
  const current = requireSelection(selection);
  const controls = semanticControls(current.approved.brief);
  const { medium, method, width, height, camera, frameAtMs, requestedBudgetMs } = request;
  if ((request.targetVersion as unknown) !== 1) throw new Error("unknown_target_version");
  if (!Object.hasOwn(METHODS, medium) || !(METHODS[medium] as readonly Method[]).includes(method)) {
    throw new Error("incompatible_method");
  }
  if (
    ![width, height].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 8192) ||
    !Number.isSafeInteger(requestedBudgetMs) ||
    requestedBudgetMs < 1 ||
    requestedBudgetMs > 1_800_000 ||
    (request.seed !== undefined &&
      (!Number.isSafeInteger(request.seed) || request.seed < 0 || request.seed > 0xffffffff)) ||
    !["top", "front", "orbit"].includes(camera) ||
    typeof (request.rightsDigest as unknown) !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(request.rightsDigest)
  ) {
    throw new Error("invalid_plan_input");
  }
  if (Array.isArray(controls.deliverables) && !controls.deliverables.includes(medium))
    throw new Error("medium_excluded");
  if (medium === "scene3d" && controls.dimensions === 2) throw new Error("incompatible_dimensions");
  if (
    (typeof controls.widthPx === "number" && controls.widthPx !== width) ||
    (typeof controls.heightPx === "number" && controls.heightPx !== height) ||
    (typeof controls.viewpoint === "string" && controls.viewpoint !== camera)
  )
    throw new Error("locked_target");
  if (typeof controls.budgetMs === "number" && requestedBudgetMs > controls.budgetMs)
    throw new Error("budget_exceeded");

  const durationMs = typeof controls.durationMs === "number" ? controls.durationMs : null;
  const framesPerSecond =
    request.framesPerSecond ?? (typeof controls.frameRate === "number" ? controls.frameRate : 30);
  if (
    !Number.isSafeInteger(framesPerSecond) ||
    framesPerSecond < 1 ||
    framesPerSecond > 120 ||
    (typeof controls.frameRate === "number" && controls.frameRate !== framesPerSecond)
  ) {
    throw new Error("locked_or_invalid_frame_rate");
  }
  if (
    frameAtMs !== null &&
    (!Number.isSafeInteger(frameAtMs) ||
      frameAtMs < 0 ||
      (durationMs !== null && frameAtMs >= durationMs))
  )
    throw new Error("invalid_frame_time");
  const frameCount =
    medium === "video" && durationMs !== null
      ? Math.ceil((durationMs * framesPerSecond) / 1000)
      : null;
  if (frameCount !== null && (frameCount > 3600 || width * height * frameCount > 2_500_000_000)) {
    throw new Error("video_budget_exceeded");
  }

  const losses: string[] = [];
  const unresolved: string[] = [];
  if (typeof controls.aspect === "string") {
    const [horizontal, vertical] = controls.aspect.split(":").map(Number);
    if (
      horizontal !== undefined &&
      vertical !== undefined &&
      width * vertical !== height * horizontal
    ) {
      losses.push("letterboxed_to_preserve_aspect");
    }
  }
  if (medium === "raster" || medium === "svg") {
    const moving =
      durationMs !== null || (controls.motion !== undefined && controls.motion !== "still");
    if (moving) {
      losses.push("motion_becomes_single_frame");
      if (frameAtMs === null) unresolved.push("select_frame");
    }
    if (controls.dimensions === 3) losses.push("projection_loses_navigation");
    if (controls.interaction !== undefined && controls.interaction !== "none")
      losses.push("interaction_omitted");
  }
  if (medium === "video" && frameCount === null) unresolved.push("set_duration");
  if (medium === "video" && controls.interaction !== undefined && controls.interaction !== "none")
    losses.push("interaction_omitted");
  if (method === "neural_raster") unresolved.push("approved_neural_backend_unavailable");

  const count = typeof controls.subjectCount === "number" ? controls.subjectCount : 1;
  const geometry = controls.geometry ?? current.direction.structure.motif;
  if (typeof geometry !== "string" || !geometry) throw new Error("geometry_missing");
  const layout =
    typeof controls.composition === "string"
      ? controls.composition
      : current.direction.structure.hierarchy;
  const subjects = Array.from({ length: count }, (_, index) => ({
    id: `form-${index + 1}`,
    geometry,
    transform: {
      order: index,
      anchor: "centre" as const,
      ...place(layout, index, count),
      zMilli: 0,
    },
  }));
  const anchors = {
    subjects,
    palette: controls.palette ?? null,
    excludedColours: controls.excludedColours ?? [],
    composition: layout,
    centreFixed: controls.centreFixed ?? null,
    centreEmpty: controls.centreEmpty ?? null,
    dimension: controls.dimensions ?? (medium === "scene3d" ? 3 : 2),
    camera,
    seedDomain:
      request.seed === undefined
        ? current.approved.semanticDigest
        : structuredDigest("art-plan/v1/seed", {
            subjects: subjects.map(({ id }) => id),
            seed: request.seed,
          }),
    material: controls.material ?? null,
    controls,
    sourceToControl: current.approved.brief.features.map(({ field, sourceSpan, origin }) => ({
      field,
      sourceSpan,
      locked: origin === "explicit" || origin === "corrected",
    })),
  };

  const jobs: { readonly kind: Stage; readonly id: string; readonly after: readonly string[] }[] =
    [];
  function stage(kind: Stage, inputs: unknown, after: readonly string[]) {
    const id = structuredDigest(`art-plan/v1/${kind}`, {
      inputs,
      after,
      scope: request.rightsDigest,
    });
    jobs.push({ kind, id, after });
    return id;
  }
  const mesh = stage(
    "geometry",
    {
      subjects: subjects.map(({ id, geometry }) => ({ id, geometry })),
      material: anchors.material,
      roughness: controls.roughnessPercent ?? null,
      opacity: controls.opacityPercent ?? null,
      dimension: anchors.dimension,
    },
    [],
  );
  const projection = stage(
    "projection",
    {
      camera,
      width,
      height,
      frameAtMs,
      composition: anchors.composition,
      palette: anchors.palette,
      excludedColours: anchors.excludedColours,
      centreFixed: anchors.centreFixed,
      centreEmpty: anchors.centreEmpty,
      aspect: controls.aspect ?? null,
      direction: current.direction.structure.id,
      transforms: subjects.map(({ id, transform }) => ({ id, transform })),
      seedDomain: anchors.seedDomain,
    },
    [mesh],
  );
  const timeline = {
    startStill: controls.startStill ?? null,
    motion: controls.motion ?? null,
    outerSpeed: controls.outerSpeed ?? null,
    loop: controls.loop ?? null,
    flashing: controls.flashing ?? null,
  };
  switch (medium) {
    case "code":
      stage(
        "source",
        {
          method,
          timeline,
          durationMs,
          framesPerSecond,
          target: controls.target ?? null,
          interaction: controls.interaction ?? null,
        },
        [projection],
      );
      break;
    case "scene3d":
      stage("layout", { method }, [projection]);
      break;
    case "svg":
      stage("source", { method, timeline, durationMs }, [projection]);
      break;
    case "raster":
      stage("render", { method, timeline, durationMs }, [projection]);
      break;
    case "video": {
      const frames = stage("render", { frameCount, framesPerSecond, durationMs, timeline }, [
        projection,
      ]);
      stage("encode", { method, framesPerSecond }, [frames]);
      break;
    }
  }
  const description = {
    version: 1 as const,
    approval: current.approved.approvedDigest,
    direction: current.digest,
    rightsDigest: request.rightsDigest,
    medium,
    method,
    targetVersion: request.targetVersion,
    requestedBudgetMs,
    artifact: ARTIFACTS[method],
    anchors,
    width,
    height,
    fit: "contain" as const,
    frameCount,
    framesPerSecond,
    durationMs,
    timeline,
    unresolved,
    losses,
    jobs,
  };
  return { ...description, digest: structuredDigest("art-plan/v1", description) };
}

export type OutputPlan = ReturnType<typeof buildPlan>;

/** The caller supplies an approved execution boundary. Constructing a plan never calls it. */
export async function dispatchPlan<T>(
  selection: Selection,
  request: PlanRequest,
  approvedPlanDigest: string,
  authorize: (plan: OutputPlan) => boolean,
  enqueue: (plan: OutputPlan, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const plan = buildPlan(selection, request);
  if (plan.digest !== approvedPlanDigest) throw new Error("stale_plan_approval");
  if (plan.unresolved.length) throw new Error("plan_needs_review");
  signal.throwIfAborted();
  if ((authorize(structuredClone(plan)) as unknown) !== true) throw new Error("dispatch_denied");
  signal.throwIfAborted();
  const result = await enqueue(plan, signal);
  signal.throwIfAborted();
  return result;
}
