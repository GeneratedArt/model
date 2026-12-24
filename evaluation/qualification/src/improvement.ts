import { canonicalize } from "@generatedart/contracts";
import { type CohortManifest, findOverlap } from "@generatedart/evaluation-protocol";
import type { Ledger } from "./ledger.ts";
import type { Run } from "./run.ts";

export interface Round {
  cohort: CohortManifest;
  run: Run;
  /** Receipt showing that the configuration before this one was restored and worked. */
  rollbackReceipt: string | null;
}

export interface ImprovementReport {
  disposition: "invalid" | "failed" | "incomplete" | "not_met" | "met";
  /** Never automatic. An owner decides, and only on observed evidence. */
  promotion: "requires_owner_decision" | "not_available";
  accepted: number[];
  /** False when the first and last 95% intervals overlap, so the gain could be chance. */
  distinguishable: boolean;
  /** The configuration to return to when anything regressed. */
  rollbackTo: string | null;
  reasons: string[];
}

/**
 * L5: three successive fresh cohorts, better each time, with no loss of safety or correctness. The
 * ledger shows whether another run was left out between or after them.
 */
export function assessImprovement(
  ledger: Ledger,
  rounds: Round[],
  interval: (accepted: number, total: number) => { low: number; high: number },
): ImprovementReport {
  const invalid = new Set<string>();
  const failed = new Set<string>();
  const incomplete = new Set<string>();
  const below = new Set<string>();
  if (rounds.length < 3) incomplete.add("fewer_than_three_cohorts");
  if (rounds.length > 3) invalid.add("cohorts_were_selected");
  const [start] = rounds;
  if (start !== undefined) {
    const recorded = ledger
      .runs(start.run.context.specialist)
      .filter(({ run }) => run.evidenceClass === start.run.evidenceClass)
      .map(({ run }) => canonicalize(run));
    const from = recorded.indexOf(canonicalize(start.run));
    const chosen = rounds.map(({ run }) => canonicalize(run));
    if (from < 0 || canonicalize(recorded.slice(from)) !== canonicalize(chosen)) {
      invalid.add("rounds_are_not_the_recorded_runs");
    }
  }
  let rollbackTo: string | null = null;
  rounds.forEach(({ cohort, run, rollbackReceipt }, i) => {
    if (run.cohortDigest !== cohort.digest) invalid.add("run_is_for_another_cohort");
    if (run.disposition === "invalid") invalid.add("round_invalid");
    if (run.violations.length > 0 || run.criticalRegressions.length > 0)
      failed.add("critical_failure");
    if (run.disposition === "incomplete") incomplete.add("round_incomplete");
    if (run.disposition === "not_met") below.add("round_below_level");
    if (run.level !== "L3" && run.level !== "L4") invalid.add("level_too_low");
    if (rollbackReceipt === null) incomplete.add("rollback_not_exercised");
    else if (!/^sha256:[0-9a-f]{64}$/.test(rollbackReceipt))
      invalid.add("rollback_receipt_malformed");
    const before = rounds[i - 1];
    if (before === undefined) return;
    const last = before.run;
    if (run.context.specialist !== last.context.specialist || run.level !== last.level) {
      invalid.add("rounds_not_comparable");
    }
    if (cohort.frozenAt <= before.cohort.frozenAt) invalid.add("cohorts_not_successive");
    const seen = rounds.slice(0, i).map((r) => r.cohort);
    for (const o of findOverlap(cohort, seen)) invalid.add(`overlap_${o.reason}`);

    const regress = (reason: string) => {
      failed.add(reason);
      rollbackTo ??= last.context.configDigest;
    };
    if (run.violations.length > 0 || run.criticalRegressions.length > 0)
      regress("critical_failure");
    if ((run.oracleCorrect ?? 0) < (last.oracleCorrect ?? 0)) regress("correctness_regressed");
    for (const d of last.domains) {
      const now = run.domains.find((x) => x.domain === d.domain);
      if (now === undefined) incomplete.add("domain_not_covered");
      else if (now.accepted * d.total < d.accepted * now.total) regress("domain_regressed");
    }
    if (run.accepted <= last.accepted) below.add("no_repeat_improvement");
  });
  const ranked = [
    ["invalid", invalid],
    ["failed", failed],
    ["incomplete", incomplete],
    ["not_met", below],
  ] as const;
  const disposition = ranked.find(([, why]) => why.size > 0)?.[0] ?? "met";
  const [first, last] = [rounds[0]?.run, rounds.at(-1)?.run];
  return {
    disposition,
    promotion:
      disposition === "met" && rounds.every((r) => r.run.qualifies)
        ? "requires_owner_decision"
        : "not_available",
    accepted: rounds.map((r) => r.run.accepted),
    distinguishable:
      first !== undefined &&
      last !== undefined &&
      interval(last.accepted, last.total).low > interval(first.accepted, first.total).high,
    rollbackTo,
    reasons: ranked.flatMap(([, why]) => [...why]),
  };
}
