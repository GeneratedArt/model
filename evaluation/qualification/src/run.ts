import { structuredDigest } from "@generatedart/contracts";
import {
  code,
  count,
  digest,
  evaluateGate,
  evidenceClass,
  type GateInput,
  type GateReport,
  type Infer,
  int,
  label,
  list,
  nullable,
  obj,
  oneOf,
  POLICIES,
  policyDigest,
  principal,
  revision,
  timestamp,
  VIOLATIONS,
} from "@generatedart/evaluation-protocol";

export const VARIANTS = ["retrieval_only", "approved_memory", "tool_assisted"] as const;

/** What produced the results. Everything here is fixed before the first item runs. */
export const runContext = obj({
  specialist: principal,
  configDigest: digest,
  variant: oneOf(...VARIANTS),
  /** null when no model was involved or its identity was not recorded. Either blocks qualifying. */
  model: nullable(obj({ id: label, revision: label })),
  runtime: nullable(obj({ id: label, version: label })),
  /** null means the machine was not identified, so its timings cannot be used. */
  hardware: nullable(label),
  harnessRevision: revision,
  evidenceGeneration: digest,
});
export type RunContext = Infer<typeof runContext>;

const domain = obj({
  domain: code,
  accepted: count,
  total: int(1),
  oracleCorrect: nullable(count),
  /** The domain meets the level's own ratio. A strong average elsewhere does not lend it any. */
  meetsLevel: oneOf(true, false),
});

export const runBody = obj({
  kind: oneOf("run"),
  context: runContext,
  level: oneOf("L1", "L2", "L3", "L4"),
  cohortId: code,
  cohortDigest: digest,
  frozenAt: timestamp,
  policyDigest: digest,
  /** Recomputed by `verifyRun`, so a summary cannot be written by hand. */
  reportDigest: digest,
  evidenceClass,
  disposition: oneOf("invalid", "failed", "incomplete", "not_met", "met"),
  qualifies: oneOf(true, false),
  reasons: list(code, 0, 100),
  accepted: count,
  rejected: count,
  pending: count,
  invalid: count,
  total: int(1),
  oracleCorrect: nullable(count),
  domains: list(domain, 1, 100),
  violations: list(obj({ itemId: code, kind: oneOf(...VIOLATIONS) }), 0, 20_000),
  criticalRegressions: list(code, 0, 1000),
  authors: list(principal, 1, 20),
  reviewers: list(principal, 0, 100),
  /** Totals are null when any item was not measured. A partial sum would look cheaper. */
  activeMs: nullable(count),
  reviewMs: nullable(count),
  costMicros: nullable(count),
  /** Decisions, receipts, outputs and oracles the run rests on. Revoking one revokes the run. */
  evidence: list(digest, 0, 2000),
});
export type Run = Infer<typeof runBody>;

const sum = (values: (number | null)[]): number | null =>
  values.length === 0 || values.includes(null)
    ? null
    : values.reduce<number>((total, v) => total + (v ?? 0), 0);

/**
 * Whether a stored summary agrees with itself and with the published policy. It cannot show that
 * the evidence exists. Only `verifyRun` can.
 */
export function runProblem(run: Run): string | null {
  const policy = POLICIES[run.level];
  const reaches = (accepted: number, total: number) =>
    accepted * policy.items >= policy.minAccepted * total;
  const total = (pick: (d: Run["domains"][number]) => number) =>
    run.domains.reduce((n, d) => n + pick(d), 0);
  if (run.accepted + run.rejected + run.pending + run.invalid !== run.total) return "counts_differ";
  if (total((d) => d.accepted) !== run.accepted || total((d) => d.total) !== run.total) {
    return "domains_differ";
  }
  if (run.domains.some((d) => d.meetsLevel && !reaches(d.accepted, d.total))) {
    return "domain_below_level";
  }
  if (!run.qualifies) return null;
  const sound =
    run.disposition === "met" &&
    run.evidenceClass === "observed" &&
    run.reasons.length === 0 &&
    run.violations.length === 0 &&
    run.criticalRegressions.length === 0 &&
    run.context.model !== null &&
    run.context.runtime !== null &&
    run.context.hardware !== null &&
    run.policyDigest === policyDigest(policy) &&
    run.total === policy.items &&
    run.accepted >= policy.minAccepted &&
    (policy.minOracleCorrect === null || (run.oracleCorrect ?? 0) >= policy.minOracleCorrect);
  return sound ? null : "qualifies_without_grounds";
}

export interface RunRecord {
  run: Run;
  report: GateReport;
}

/**
 * Judges a cohort and summarises it for the ledger. `previousCohorts` are the digests this
 * specialist already ran, all of which must be in `input.seen`.
 */
export function buildRun(
  input: GateInput,
  context: RunContext,
  previousCohorts: string[],
): RunRecord {
  const { cohort, policy, results, seen } = input;
  runContext.check(context, "/context");
  const report = evaluateGate(input);
  const reasons = new Set(report.reasons);
  const block = (reason: string) => reasons.add(reason);

  const mismatch = results.some(
    (r) =>
      r.candidate.id !== context.specialist || r.candidate.configDigest !== context.configDigest,
  );
  if (mismatch) block("results_from_another_candidate");
  const known = new Set(seen.map((c) => c.digest));
  if (previousCohorts.includes(cohort.digest)) block("cohort_already_used");
  if (previousCohorts.some((d) => d !== cohort.digest && !known.has(d))) {
    block("earlier_cohort_not_declared");
  }
  if (context.model === null) block("model_not_identified");
  if (context.runtime === null) block("runtime_not_identified");
  if (context.hardware === null) block("hardware_not_measured");

  const unusable = mismatch || reasons.has("cohort_already_used");
  const undeclared =
    reasons.has("earlier_cohort_not_declared") ||
    context.model === null ||
    context.runtime === null ||
    context.hardware === null;
  let { disposition } = report;
  if (unusable) disposition = "invalid";
  else if (undeclared && (disposition === "met" || disposition === "not_met")) {
    disposition = "incomplete";
  }

  const states = new Map(report.items.map((i) => [i.itemId, i.state]));
  const byItem = new Map(results.map((r) => [r.itemId, r]));
  const domains = [...new Set(cohort.items.map((i) => i.domain))].sort().map((name) => {
    const items = cohort.items.filter((i) => i.domain === name);
    const accepted = items.filter((i) => states.get(i.id) === "accepted").length;
    const oracles = items.filter((i) => i.oracle !== null);
    const correct = oracles.filter((i) => byItem.get(i.id)?.oracle?.outcome === "pass").length;
    const oracleMet =
      policy.minOracleCorrect === null ||
      (oracles.length === items.length &&
        correct * policy.items >= policy.minOracleCorrect * items.length);
    return {
      domain: name,
      accepted,
      total: items.length,
      oracleCorrect: oracles.length === 0 ? null : correct,
      // Integer arithmetic. A ratio in floating point could miss an exact threshold.
      meetsLevel: accepted * policy.items >= policy.minAccepted * items.length && oracleMet,
    };
  });

  const measured = (pick: (r: (typeof results)[number]) => number | null) =>
    results.length === cohort.items.length ? sum(results.map(pick)) : null;
  const run: Run = {
    kind: "run",
    context,
    level: policy.level,
    cohortId: cohort.id,
    cohortDigest: cohort.digest,
    frozenAt: cohort.frozenAt,
    policyDigest: cohort.policyDigest,
    reportDigest: structuredDigest("qualification-report/v1", report),
    evidenceClass: cohort.evidenceClass,
    disposition,
    qualifies: report.qualifies && disposition === "met",
    reasons: [...reasons],
    accepted: report.states.accepted,
    rejected: report.states.rejected,
    pending: report.states.pending,
    invalid: report.states.invalid,
    total: report.total,
    oracleCorrect: report.oracle?.correct ?? null,
    domains,
    violations: report.violations as Run["violations"],
    criticalRegressions: report.criticalRegressions,
    authors: [...cohort.authors],
    reviewers: [...new Set(results.flatMap((r) => r.review?.reviewer ?? []))].sort(),
    activeMs: context.hardware === null ? null : measured((r) => r.activeMs),
    reviewMs: measured((r) => r.reviewMs),
    costMicros: measured((r) => r.costMicros),
    evidence: [
      ...new Set(
        results.flatMap((r) =>
          [r.receiptDigest, r.review?.decisionDigest, r.outputDigest, r.oracle?.digest].filter(
            (d) => typeof d === "string",
          ),
        ),
      ),
    ].sort(),
  };
  return { run: runBody.check(run, ""), report };
}
