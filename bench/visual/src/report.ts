import { type RecordOf, structuredDigest, validateRecord } from "@generatedart/contracts";
import type { AnimationResult } from "./animation.ts";
import type { Comparison } from "./compare.ts";
import type { HumanResult } from "./human.ts";
import type { PerformanceResult } from "./performance.ts";
import type { DecodedPng } from "./png.ts";

/** Whether the artwork ran as its own specification requires. Supplied by its test oracle. */
export interface TechnicalResult {
  status: "pass" | "fail" | "not_run";
  failures: string[];
}

/** Whether the delivered file itself is sound, whatever it shows. */
export interface IntegrityResult {
  status: "pass" | "fail";
  reason: string | null;
}

export interface Dimensions {
  technical: TechnicalResult;
  integrity: IntegrityResult;
  /** null when the file could not be decoded. Holds geometry, pixels, perceptual and color. */
  image: Comparison | null;
  /** null for a still work. */
  animation: AnimationResult | null;
  performance: PerformanceResult;
  human: HumanResult;
}

export interface VisualReport {
  itemId: string;
  evidenceClass: "synthetic" | "observed";
  platform: string;
  dimensions: Dimensions;
  /** Dimensions that failed. */
  failed: string[];
  /** Dimensions with no usable result. None of these is a pass. */
  unresolved: string[];
  note: "There is no overall score. Technical results say nothing about artistic merit.";
}

export function buildReport(
  itemId: string,
  evidenceClass: VisualReport["evidenceClass"],
  platform: string,
  dimensions: Dimensions,
): VisualReport {
  const { image, animation } = dimensions;
  const statuses: [string, string][] = [
    ["technical", dimensions.technical.status],
    ["integrity", dimensions.integrity.status],
    ["geometry", image?.geometry.status ?? "not_measured"],
    ["pixels", image?.pixels?.status ?? "not_measured"],
    ["perceptual", image?.perceptual?.status ?? "not_measured"],
    ["color", image?.color.status ?? "not_measured"],
    ...(animation === null ? [] : [["animation", animation.status] as [string, string]]),
    ["performance", dimensions.performance.status],
    ["human", dimensions.human.status],
  ];
  const failed = statuses.filter(([, s]) => s === "fail" || s === "vetoed").map(([name]) => name);
  if (dimensions.human.reasons.includes("intent_not_preserved")) failed.push("human");
  return {
    itemId,
    evidenceClass,
    platform,
    dimensions,
    failed,
    unresolved: statuses
      .filter(([, s]) => !["pass", "fail", "vetoed", "agreed"].includes(s))
      .map(([name]) => name),
    note: "There is no overall score. Technical results say nothing about artistic merit.",
  };
}

export interface Baseline {
  itemId: string;
  platform: string;
  pixelDigest: string;
  /** The same pixels under another colour profile look different. */
  profile: DecodedPng["profile"];
  tolerancesDigest: string;
  /** Digest of the decision that approved it. */
  approvedBy: string;
}

export type BaselineChange =
  { changed: true; baseline: Baseline } | { changed: false; reason: string };

type Proposed = Omit<Baseline, "approvedBy">;
/** What a person approves: this image, for this item, on this platform, within these limits. */
const contentOf = ({ itemId, platform, pixelDigest, profile, tolerancesDigest }: Proposed) => ({
  itemId,
  platform,
  pixelDigest,
  profile,
  tolerancesDigest,
});
export const baselineDigest = (next: Proposed) =>
  structuredDigest("visual-baseline/v2", contentOf(next));

/** A reference changes only when a person who did not make the change approves that exact image. */
export function changeBaseline(
  next: Proposed & { proposedBy: string },
  decision: RecordOf<"Decision"> | null,
  now: Date,
): BaselineChange {
  const no = (reason: string): BaselineChange => ({ changed: false, reason });
  if (decision === null) return no("approval_missing");
  const d = validateRecord(decision) as RecordOf<"Decision">;
  if (d.kind !== "review" || d.verdict !== "approve") return no("not_an_approval");
  if (d.target.digest !== baselineDigest(next)) return no("approval_for_another_baseline");
  if (d.target.authoredBy !== next.proposedBy) return no("approval_names_another_author");
  // The contract already refuses a decider who is the named author.
  if (d.provenance.method !== "human") return no("a_model_cannot_approve_a_reference");
  if (d.createdAt > now.toISOString()) return no("approval_from_the_future");
  if (d.expiresAt !== null && d.expiresAt <= now.toISOString()) return no("approval_expired");
  return { changed: true, baseline: { ...contentOf(next), approvedBy: d.digest } };
}
