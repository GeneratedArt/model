import {
  bool,
  code,
  type Infer,
  num,
  nullable,
  obj,
  oneOf,
  principal,
  unique,
} from "@generatedart/evaluation-protocol";

/** One person's view of one artwork. There is no number to average, on purpose. */
export const humanReview = obj({
  itemId: code,
  reviewer: principal,
  capacity: oneOf("reviewer", "artist"),
  /** The reviewer did not know which tool or model produced which version. */
  blinded: bool,
  intentPreserved: oneOf("yes", "no", "unsure"),
  /** A preference, kept apart from correctness. */
  preference: oneOf("reference", "candidate", "none"),
  veto: bool,
  minutes: nullable(num(0, 10_000)),
});
export type HumanReview = Infer<typeof humanReview>;

export interface HumanResult {
  status: "pending" | "agreed" | "disagreed" | "vetoed";
  reasons: string[];
  /** Kept whole. A summary would hide who disagreed about what. */
  reviews: HumanReview[];
  /** null while any review has no recorded time. */
  minutes: number | null;
}

/** Two blinded reviewers who did not make the work, and an artist whose veto always stands. */
export function assessHuman(itemId: string, reviews: HumanReview[], makers: string[]): HumanResult {
  const mine = reviews
    .map((r, i) => humanReview.check(r, `/${i}`))
    .filter((r) => r.itemId === itemId);
  unique(mine, (r) => r.reviewer, "/reviews");
  const panel = mine.filter(
    (r) => r.capacity === "reviewer" && r.blinded && !makers.includes(r.reviewer),
  );
  const end = (status: HumanResult["status"], ...reasons: string[]): HumanResult => ({
    status,
    reasons,
    reviews: mine,
    minutes: mine.some((r) => r.minutes === null)
      ? null
      : mine.reduce((sum, r) => sum + (r.minutes ?? 0), 0),
  });
  if (mine.some((r) => r.veto && r.capacity === "artist")) return end("vetoed", "artist_veto");
  if (panel.length < 2) return end("pending", "needs_two_blinded_reviewers");
  const views = new Set(panel.map((r) => r.intentPreserved));
  if (views.size > 1 || views.has("unsure") || panel.some((r) => r.veto)) {
    return end("disagreed", "reviewers_disagree_or_are_unsure");
  }
  return end("agreed", views.has("yes") ? "intent_preserved" : "intent_not_preserved");
}
