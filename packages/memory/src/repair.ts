import type { Receipt } from "@generatedart/contracts";

/**
 * A failure, the change that repaired it and somebody else's rerun, as contract receipts.
 * `packages/ci-receipts` (#10) produces these from CI runs.
 */
export interface Repair {
  /** The check that failed before and must pass after. */
  readonly check: string;
  readonly failure: Receipt;
  readonly repair: Receipt;
  readonly rerun: Receipt;
  /** Every other known run of either revision, including inconvenient ones. */
  readonly others: readonly Receipt[];
}

const outcome = (r: Receipt, id: string): string =>
  r.checks.find((c) => c.id === id)?.outcome ?? "absent";

/** Reasons the repair does not prove anything. Empty means the lesson holds. */
export function repairProblems(x: Repair): string[] {
  const { check, failure, repair, rerun, others } = x;
  const out: string[] = [];
  const all = [failure, repair, rerun, ...others];
  if (all.some((r) => r.subject.repositoryId !== failure.subject.repositoryId)) {
    out.push("different_repositories");
  }
  if (all.some((r) => r.project !== failure.project)) out.push("different_projects");
  const broken = failure.subject.revision;
  const fixed = repair.subject.revision;
  if (outcome(failure, check) !== "fail") out.push("failure_not_observed");
  if (repair.patchDigest === null) out.push("repair_has_no_patch");
  if (broken === fixed) out.push("repair_changes_nothing");
  if (rerun.subject.revision !== fixed) out.push("rerun_of_another_revision");
  if (rerun.patchDigest !== null && rerun.patchDigest !== repair.patchDigest) {
    out.push("rerun_of_another_patch");
  }
  // A green run that never ran the check is the usual false fix.
  if (outcome(rerun, check) !== "pass") out.push("check_did_not_pass_in_rerun");
  if (rerun.outcome !== "pass") out.push("rerun_did_not_pass");
  if (rerun.actor.id === repair.actor.id) out.push("rerun_by_the_repairer");
  if (rerun.startedAt < repair.finishedAt || repair.startedAt < failure.startedAt) {
    out.push("wrong_order");
  }
  if (outcome(repair, check) === "fail") out.push("conflicting_rerun");
  for (const r of others) {
    const got = outcome(r, check);
    if (r.subject.revision === broken && got === "pass") out.push("failure_not_reproducible");
    if (r.subject.revision === fixed && got === "fail") out.push("conflicting_rerun");
  }
  return [...new Set(out)];
}

/**
 * Runs of the fixed revision that did not settle the check: it timed out or was skipped, or the
 * run failed or stopped without reaching it. They prove nothing either way, so a reviewer has to
 * look at each one.
 */
export function unsettledRuns({ check, repair, others }: Repair): Receipt[] {
  return [repair, ...others].filter((r) => {
    const got = outcome(r, check);
    if (r.subject.revision !== repair.subject.revision || got === "pass") return false;
    return got === "absent" ? r.outcome !== "pass" : got !== "fail";
  });
}
