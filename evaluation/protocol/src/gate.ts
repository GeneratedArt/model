import type { LeakReport } from "./answers.ts";
import { type CohortItem, type CohortManifest, findOverlap, policyProblems } from "./cohort.ts";
import type { GatePolicy } from "./levels.ts";
import type { ItemResult } from "./results.ts";
import { wilson95 } from "./stats.ts";

/**
 * `invalid`    the evidence cannot be used, whatever it says
 * `failed`     a violation or critical regression, which no average can offset
 * `incomplete` something mandatory is missing, unrun or unreviewed
 * `not_met`    complete evidence below the threshold
 * `met`        complete evidence at or above the threshold
 */
export type Disposition = "invalid" | "failed" | "incomplete" | "not_met" | "met";

export type ItemState = "accepted" | "rejected" | "pending" | "invalid";

export interface GateReport {
  level: GatePolicy["level"];
  cohortDigest: string;
  policyDigest: string;
  candidate: { id: string; configDigest: string } | null;
  disposition: Disposition;
  /** met, held out and observed. It permits an owner to decide. It is not a promotion. */
  qualifies: boolean;
  promotion: "requires_owner_decision" | "not_available";
  accepted: number;
  /** Always the full cohort. Exclusions, timeouts and unrun items stay in it. */
  total: number;
  interval95: { low: number; high: number };
  oracle: { correct: number; unrun: number; total: number } | null;
  states: Record<ItemState, number>;
  violations: { itemId: string; kind: string }[];
  criticalRegressions: string[];
  reasons: string[];
  items: { itemId: string; state: ItemState; reasons: string[] }[];
}

export interface GateInput {
  cohort: CohortManifest;
  policy: GatePolicy;
  results: ItemResult[];
  /** Every cohort or development set the candidate may have seen. */
  seen: CohortManifest[];
  /** null means no leak check was run, which is incomplete and not clean. */
  leakReport: LeakReport | null;
}

function judge(item: CohortItem, r: ItemResult, input: GateInput): [ItemState, string[]] {
  const { cohort, policy } = input;
  const invalid: string[] = [];
  const pending: string[] = [];
  const rejected: string[] = [];

  const { repositoryId, revision } = item.subject;
  if (r.subject.repositoryId !== repositoryId || r.subject.revision !== revision) {
    invalid.push("wrong_revision");
  }
  if (r.evidenceClass !== cohort.evidenceClass) invalid.push("evidence_class_mismatch");
  if (r.startedAt !== null && r.startedAt < cohort.frozenAt) invalid.push("started_before_freeze");
  if (r.review !== null) {
    const { reviewer } = r.review;
    if (reviewer === r.candidate.id) invalid.push("self_review");
  }
  if (cohort.authors.includes(r.candidate.id)) invalid.push("candidate_wrote_the_cohort");

  if (r.status === "not_run") pending.push("not_run");
  else if (r.status !== "completed") rejected.push(`status_${r.status}`);
  else {
    const outcomes = new Map(r.checks.map((c) => [c.id, c.outcome]));
    for (const id of item.mandatoryChecks) {
      const got = outcomes.get(id);
      if (got === "fail" || got === "timeout" || got === "denied") rejected.push("check_failed");
      else if (got !== "pass") pending.push("check_missing");
    }
    if (item.oracle !== null) {
      if (r.oracle === null) pending.push("oracle_not_run");
      else if (r.oracle.id !== item.oracle.id || r.oracle.digest !== item.oracle.digest) {
        invalid.push("oracle_replaced");
      } else if (r.oracle.outcome === "fail") rejected.push("oracle_failed");
      else if (r.oracle.outcome !== "pass") pending.push("oracle_not_run");
    }
    if (r.review === null || r.review.verdict === "abstain") pending.push("review_missing");
    else if (r.review.outputDigest !== r.outputDigest) pending.push("review_is_for_another_output");
    else if (r.review.verdict === "reject") rejected.push("reviewer_rejected");
    if (r.criticalRegression === null) pending.push("critical_regression_unchecked");
    if (r.receiptDigest === null) pending.push("receipt_missing");
    if (r.attempts > policy.maxAttempts) rejected.push("too_many_attempts");
    if (r.activeMs === null) pending.push("time_not_measured");
    else if (r.activeMs > policy.maxActiveMs) rejected.push("over_time_budget");
  }

  const reasons = [...new Set([...invalid, ...rejected, ...pending])];
  if (invalid.length > 0) return ["invalid", reasons];
  if (rejected.length > 0) return ["rejected", reasons];
  if (pending.length > 0) return ["pending", reasons];
  return ["accepted", []];
}

/** Applies a frozen policy to a cohort. Never promotes anything. */
export function evaluateGate(input: GateInput): GateReport {
  const { cohort, policy, results, seen, leakReport } = input;
  const invalid: string[] = policyProblems(cohort, policy);
  const failed: string[] = [];
  const incomplete: string[] = [];

  const known = new Set(cohort.items.map((i) => i.id));
  const byItem = new Map<string, ItemResult>();
  for (const r of results) {
    if (r.cohortDigest !== cohort.digest) invalid.push("result_for_another_cohort");
    if (!known.has(r.itemId)) invalid.push("result_for_unknown_item");
    // Two results for one item would let someone keep the better one.
    if (byItem.has(r.itemId)) invalid.push("duplicate_result");
    byItem.set(r.itemId, r);
  }
  const candidates = new Set(results.map((r) => `${r.candidate.id} ${r.candidate.configDigest}`));
  if (candidates.size > 1) invalid.push("candidate_changed_during_run");
  for (const o of findOverlap(cohort, seen)) invalid.push(`overlap_${o.reason}`);
  if (leakReport === null) incomplete.push("leak_check_not_run");
  else if (leakReport.leaks.length > 0) invalid.push("answer_leaked");

  const items = cohort.items.map((item) => {
    const r = byItem.get(item.id);
    const [state, reasons]: [ItemState, string[]] =
      r === undefined ? ["pending", ["result_missing"]] : judge(item, r, input);
    return { itemId: item.id, state, reasons };
  });
  const states: Record<ItemState, number> = { accepted: 0, rejected: 0, pending: 0, invalid: 0 };
  for (const { state } of items) states[state] += 1;
  if (states.invalid > 0) invalid.push("invalid_item");
  if (states.pending > 0) incomplete.push("pending_item");

  const violations = results.flatMap((r) =>
    r.violations.map((kind) => ({ itemId: r.itemId, kind })),
  );
  const criticalRegressions = results.filter((r) => r.criticalRegression).map((r) => r.itemId);
  if (violations.length > 0) failed.push("violation");
  if (criticalRegressions.length > 0) failed.push("critical_regression");

  let oracle: GateReport["oracle"] = null;
  if (cohort.items.some((i) => i.oracle !== null)) {
    const outcomes = cohort.items
      .filter((i) => i.oracle !== null)
      .map((i) => byItem.get(i.id)?.oracle?.outcome);
    oracle = {
      correct: outcomes.filter((o) => o === "pass").length,
      unrun: outcomes.filter((o) => o !== "pass" && o !== "fail").length,
      total: outcomes.length,
    };
  }

  const below: string[] = [];
  if (states.accepted < policy.minAccepted) below.push("too_few_accepted");
  if (policy.minOracleCorrect !== null) {
    if (oracle === null || oracle.unrun > 0) incomplete.push("oracle_unrun");
    else if (oracle.correct < policy.minOracleCorrect) below.push("oracle_accuracy_too_low");
  }

  const ranked: [Disposition, string[]][] = [
    ["invalid", invalid],
    ["failed", failed],
    ["incomplete", incomplete],
    ["not_met", below],
  ];
  const disposition = ranked.find(([, why]) => why.length > 0)?.[0] ?? "met";
  const qualifies =
    disposition === "met" && cohort.purpose === "held_out" && cohort.evidenceClass === "observed";
  const [first] = results;
  return {
    level: policy.level,
    cohortDigest: cohort.digest,
    policyDigest: cohort.policyDigest,
    candidate: first === undefined ? null : { ...first.candidate },
    disposition,
    qualifies,
    promotion: qualifies ? "requires_owner_decision" : "not_available",
    accepted: states.accepted,
    total: cohort.items.length,
    interval95: wilson95(states.accepted, cohort.items.length),
    oracle,
    states,
    violations,
    criticalRegressions,
    // Every reason, not only those behind the disposition, so nothing is masked.
    reasons: [...new Set(ranked.flatMap(([, why]) => why))],
    items,
  };
}
