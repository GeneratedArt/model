import { type Comparison, compareImages, type Tolerances } from "./compare.ts";
import type { DecodedPng } from "./png.ts";

export interface Frame {
  /** Time on the artwork's own clock. */
  atMs: number;
  image: DecodedPng;
}

export interface AnimationResult {
  status: "pass" | "fail" | "not_measured";
  reasons: string[];
  checkpoints: { atMs: number; comparison: Comparison | null }[];
  /** Candidate frames matched another reference frame. Positive means it runs ahead. */
  drift: { atMs: number; matchesMs: number }[];
}

/** Compares declared checkpoints. A missing one fails. Extra candidate frames are ignored. */
export function compareAnimation(
  reference: Frame[],
  candidate: Frame[],
  limits: Tolerances,
): AnimationResult {
  if (reference.length < 2) {
    return {
      status: "not_measured",
      reasons: ["needs_two_checkpoints"],
      checkpoints: [],
      drift: [],
    };
  }
  const byTime = new Map(candidate.map((f) => [f.atMs, f]));
  const reasons = new Set<string>();
  const drift: AnimationResult["drift"] = [];
  const checkpoints = reference.map(({ atMs, image }) => {
    const got = byTime.get(atMs);
    if (got === undefined) {
      reasons.add("checkpoint_missing");
      return { atMs, comparison: null };
    }
    const comparison = compareImages(image, got.image, limits);
    if (
      comparison.geometry.status !== "pass" ||
      comparison.pixels?.status !== "pass" ||
      comparison.perceptual?.status !== "pass" ||
      comparison.color.status === "fail" ||
      comparison.color.reason === "profile_differs"
    ) {
      reasons.add("checkpoint_differs");
      const match = reference.find(
        (f) => f.atMs !== atMs && f.image.pixelDigest === got.image.pixelDigest,
      );
      if (match !== undefined) {
        drift.push({ atMs, matchesMs: match.atMs });
        reasons.add("timing_drift");
      }
    }
    return { atMs, comparison };
  });
  const distinct = (frames: Frame[]) => new Set(frames.map((f) => f.image.pixelDigest)).size;
  const matched = reference.flatMap((f) => byTime.get(f.atMs) ?? []);
  if (distinct(reference) > 1 && matched.length > 1 && distinct(matched) === 1) {
    reasons.add("animation_frozen");
  }
  // Equal profiles that this package cannot convert: the frames may match, but colour is unknown.
  const failed = reasons.size > 0;
  const unmeasured = checkpoints.some((c) => c.comparison?.color.reason === "profile_not_srgb");
  if (unmeasured) reasons.add("color_not_measured");
  return {
    status: failed ? "fail" : unmeasured ? "not_measured" : "pass",
    reasons: [...reasons].sort(),
    checkpoints,
    drift,
  };
}
