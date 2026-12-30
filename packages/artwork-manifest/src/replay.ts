import type { ArtworkManifest, Environment } from "./generated/manifest.ts";
import { recipeDigest } from "./digests.ts";

/** What a harness saw. Null means not measured, which is never treated as agreement. */
export interface ReplayObservation {
  recipeDigest: string;
  environment: Environment;
  /** Names of every external input the work touched, declared or not. */
  externalInputs: string[];
  frames: {
    frame: number;
    rgbaDigest: string;
    /**
     * Share of pixels where some channel is further than the manifest's `maxChannelDelta`
     * from the reference. Needed for the bounded-visual class only.
     */
    changedPixelRatio: number | null;
  }[];
  traceDigest: string | null;
  states: { event: number; stateDigest: string }[];
  invariants: { id: string; held: boolean }[];
  variation: { samples: number; distinct: number } | null;
}

export interface ReplayVerdict {
  outcome: "pass" | "fail" | "inconclusive";
  reasons: string[];
}

const sameEnvironment = (a: Environment, b: Environment) =>
  a.engine === b.engine &&
  a.engineVersion === b.engineVersion &&
  a.graphicsApi === b.graphicsApi &&
  a.adapterClass === b.adapterClass &&
  a.adapter === b.adapter;

/** No browser environment is asserted by a trusted CPU reference replay. */
export type ReferenceReplayObservation = Omit<ReplayObservation, "environment"> & {
  readonly rendererDigest: string;
};

export function judgeReferenceReplay(
  m: ArtworkManifest,
  seen: ReferenceReplayObservation,
): ReplayVerdict {
  if (
    m.provenance.evidenceClass !== "synthetic" ||
    m.status !== "draft" ||
    m.runtime.renderer.name !== "creative-cpu-reference" ||
    m.runtime.pinnedEnvironment !== null
  )
    return { outcome: "inconclusive", reasons: ["reference_replay_not_applicable"] };
  if (m.runtime.renderer.digest === null || m.runtime.renderer.digest !== seen.rendererDigest) {
    return { outcome: "fail", reasons: ["reference_renderer_differs"] };
  }
  return judgeObservation(m, seen, null, true);
}

/**
 * Judge a replay by the promise the artist made, and only that promise.
 * This is a technical result. It says nothing about the quality of the work.
 */
export function judgeReplay(m: ArtworkManifest, seen: ReplayObservation): ReplayVerdict {
  return judgeObservation(m, seen, seen.environment);
}

function judgeObservation(
  m: ArtworkManifest,
  seen: Omit<ReplayObservation, "environment">,
  environment: Environment | null,
  matchedReference = false,
): ReplayVerdict {
  const fail: string[] = [];
  const open: string[] = [];
  if (seen.recipeDigest !== recipeDigest(m)) fail.push("recipe_differs");
  const declared = new Set(m.externalInputs.map((x) => x.name));
  if (seen.externalInputs.some((name) => !declared.has(name)))
    fail.push("undeclared_external_input");

  const r = m.reproducibility;
  switch (r.class) {
    case "frozen": {
      const pinned = m.runtime.pinnedEnvironment;
      const at =
        matchedReference ||
        (pinned !== null && environment !== null && sameEnvironment(pinned, environment));
      if (r.checkpoints.length === 0) open.push("no_checkpoints");
      for (const c of r.checkpoints) {
        // A frame reported twice must agree both times.
        const frames = seen.frames.filter((f) => f.frame === c.frame);
        if (frames.length === 0) open.push("frame_missing");
        else if (frames.some((f) => f.rgbaDigest !== c.rgbaDigest)) {
          // The promise covers the pinned environment only.
          if (at) fail.push("pixels_differ");
          else open.push("environment_differs");
        }
      }
      break;
    }
    case "bounded-visual":
      if (r.checkpoints.length === 0) open.push("no_checkpoints");
      for (const c of r.checkpoints) {
        const frames = seen.frames.filter((f) => f.frame === c.frame);
        if (frames.length === 0) open.push("frame_missing");
        for (const { rgbaDigest, changedPixelRatio: share } of frames) {
          if (rgbaDigest === c.rgbaDigest) continue;
          // Written so that NaN and impossible shares count as not measured.
          if (share === null || !(share >= 0 && share <= 1)) open.push("difference_not_measured");
          else if (share > r.maxChangedPixelRatio) fail.push("outside_tolerance");
        }
      }
      break;
    case "interactive":
      if (r.checkpoints.length === 0) open.push("no_checkpoints");
      if (r.traceDigest === null) open.push("no_trace_recorded");
      else if (seen.traceDigest === null) open.push("trace_not_measured");
      else if (seen.traceDigest !== r.traceDigest) fail.push("trace_differs");
      for (const c of r.checkpoints) {
        const states = seen.states.filter((s) => s.event === c.event);
        if (states.length === 0) open.push("state_missing");
        else if (states.some((s) => s.stateDigest !== c.stateDigest)) fail.push("state_differs");
      }
      break;
    case "variable":
      for (const { id } of r.invariants) {
        const checks = seen.invariants.filter((i) => i.id === id);
        if (checks.length === 0) open.push("invariant_not_checked");
        else if (checks.some((i) => !i.held)) fail.push("invariant_broken");
      }
      if (r.invariants.length === 0 && r.expectedVariation === null) open.push("nothing_promised");
      if (r.expectedVariation !== null) {
        const v = seen.variation;
        if (
          v === null ||
          !(v.samples >= r.expectedVariation.samples && v.distinct >= 0 && v.distinct <= v.samples)
        )
          open.push("variation_not_measured");
        else if (v.distinct < r.expectedVariation.minDistinct) fail.push("too_little_variation");
      }
      break;
  }
  const reasons = [...new Set([...fail, ...open])];
  return { outcome: fail.length > 0 ? "fail" : open.length > 0 ? "inconclusive" : "pass", reasons };
}

/**
 * Compare a raster with its reference, both decoded RGBA of the same size. The ratio is the
 * number of changed pixels over the number the reference draws, at most 1. Drawn means
 * different from the most common color, so a small mark does not vanish in a large ground.
 */
export function compareRasters(a: Uint8Array, b: Uint8Array, maxChannelDelta: number) {
  if (a.length !== b.length || a.length === 0 || a.length % 4 !== 0) {
    throw new RangeError("rasters must be non-empty RGBA data of the same size");
  }
  let changed = 0;
  let largestDelta = 0;
  for (let p = 0; p < a.length; p += 4) {
    let delta = 0;
    for (let c = p; c < p + 4; c++) delta = Math.max(delta, Math.abs((a[c] ?? 0) - (b[c] ?? 0)));
    if (delta > maxChannelDelta) changed++;
    largestDelta = Math.max(largestDelta, delta);
  }
  // Equal colors stand together once sorted, so the longest run is the ground.
  const colors = new Uint32Array(new Uint8Array(a).buffer).sort();
  let ground = 0;
  let start = 0;
  for (let i = 1; i <= colors.length; i++) {
    if (i < colors.length && colors[i] === colors[start]) continue;
    ground = Math.max(ground, i - start);
    start = i;
  }
  const drawn = Math.max(a.length / 4 - ground, 1);
  return { changedPixelRatio: Math.min(changed / drawn, 1), largestDelta };
}
