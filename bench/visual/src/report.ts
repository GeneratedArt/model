import { type RecordOf, validateRecord } from "@generatedart/contracts";
import type { AnimationResult } from "./animation.ts";
import type { Comparison } from "./compare.ts";
import type { HumanResult } from "./human.ts";
import type { PerformanceResult } from "./performance.ts";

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
  tolerancesDigest: string;
  /** Digest of the decision that approved it. */
  approvedBy: string;
}

export type BaselineChange =
  { changed: true; baseline: Baseline } | { changed: false; reason: string };

/** A reference changes only when a person who did not make the change approves that exact image. */
export function changeBaseline(
  next: Omit<Baseline, "approvedBy"> & { proposedBy: string },
  decision: RecordOf<"Decision"> | null,
  now: Date,
): BaselineChange {
  const no = (reason: string): BaselineChange => ({ changed: false, reason });
  if (decision === null) return no("approval_missing");
  const d = validateRecord(decision) as RecordOf<"Decision">;
  if (d.kind !== "review" || d.verdict !== "approve") return no("not_an_approval");
  if (d.target.digest !== next.pixelDigest) return no("approval_for_another_image");
  if (d.target.authoredBy !== next.proposedBy) return no("approval_names_another_author");
  if (d.decidedBy.id === next.proposedBy) return no("self_approval");
  if (d.provenance.method !== "human") return no("a_model_cannot_approve_a_reference");
  if (d.expiresAt !== null && d.expiresAt <= now.toISOString()) return no("approval_expired");
  const { itemId, platform, pixelDigest, tolerancesDigest } = next;
  return {
    changed: true,
    baseline: { itemId, platform, pixelDigest, tolerancesDigest, approvedBy: d.digest },
  };
}
