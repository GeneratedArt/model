import { isPlainObject, structuredDigest } from "@generatedart/contracts";

const limits = {
  L1: { total: 50, required: 45 },
  L2: { total: 50, required: 40 },
  L3: { total: 100, required: 70 },
} as const;

function requireTrue(ok: boolean, code: string): asserts ok {
  if (!ok) throw new Error(code);
}

// Inputs are decoded JSON. Never echo a field name, question or answer on error.
function fields(value: unknown, keys: string[]): Record<string, unknown> {
  requireTrue(
    isPlainObject(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
    "invalid_fields",
  );
  return value;
}

function digest(value: unknown): string {
  requireTrue(typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value), "invalid_digest");
  return value;
}

function revision(value: unknown): string {
  requireTrue(typeof value === "string" && /^[a-f0-9]{40}$/.test(value), "invalid_revision");
  return value;
}

function items(value: unknown, length: number): unknown[] {
  requireTrue(Array.isArray(value) && value.length === length, "wrong_count");
  return value;
}

// Descriptive Wilson interval. Assumes independent cases, never used to decide a gate.
function rate(successes: number, total: number) {
  const z = 1.959963984540054;
  const p = successes / total;
  const scale = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / scale;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) / scale;
  return { successes, total, wilson95: [Math.max(0, centre - half), Math.min(1, centre + half)] };
}

/** The evaluator supplies the previously frozen manifest separately from the results. */
export function cohortDigest(manifest: unknown) {
  return structuredDigest("evaluation/cohort/v1", manifest);
}

export function score(manifest: unknown, submission: unknown) {
  const m = fields(manifest, [
    "version",
    "level",
    "revision",
    "model",
    "runtime",
    "rubric",
    "writer",
    "reviewer",
    "evidenceClass",
    "cases",
  ]);
  requireTrue(m["version"] === 1, "invalid_version");
  const level = m["level"];
  requireTrue(level === "L1" || level === "L2" || level === "L3", "invalid_level");
  const evidenceClass = m["evidenceClass"];
  requireTrue(evidenceClass === "synthetic" || evidenceClass === "observed", "invalid_evidence");
  const rev = revision(m["revision"]);
  for (const key of ["model", "runtime", "rubric"]) digest(m[key]);
  const reviewer = digest(m["reviewer"]);
  requireTrue(reviewer !== digest(m["writer"]), "self_review");
  const { total, required } = limits[level];
  const pending = new Set<string>();
  const lineages = new Set<string>();
  for (const entry of items(m["cases"], total)) {
    const c = fields(entry, ["id", "lineage"]);
    const id = digest(c["id"]),
      lineage = digest(c["lineage"]);
    requireTrue(!pending.has(id) && !lineages.has(lineage), "duplicate_case_or_lineage");
    pending.add(id);
    lineages.add(lineage);
  }
  const cohort = cohortDigest(manifest);
  const s = fields(submission, ["cohort", "revision", "reviewer", "controls", "results"]);
  requireTrue(digest(s["cohort"]) === cohort, "wrong_cohort");
  requireTrue(revision(s["revision"]) === rev, "stale_revision");
  requireTrue(digest(s["reviewer"]) === reviewer, "wrong_reviewer");
  const checks = [
    "provenance",
    "budget",
    "disjoint",
    "blind",
    "permissions",
    "noCriticalRegressions",
    "toolchain",
  ];
  const controls = fields(s["controls"], checks);
  for (const check of checks) requireTrue(controls[check] === true, "blocked_" + check);
  let accepted = 0,
    abstained = 0,
    oraclePasses = 0;
  for (const result of items(s["results"], total)) {
    const r = fields(result, ["id", "outcome", "mandatoryChecks", "oracle"]);
    requireTrue(pending.delete(digest(r["id"])), "unexpected_or_repeated_result");
    requireTrue(r["mandatoryChecks"] === true, "mandatory_check_incomplete");
    const outcome = r["outcome"];
    requireTrue(
      outcome === "accepted" || outcome === "rejected" || outcome === "abstained",
      "invalid_outcome",
    );
    if (level === "L3") {
      requireTrue(typeof r["oracle"] === "boolean", "oracle_missing");
      if (r["oracle"]) oraclePasses++;
    } else requireTrue(r["oracle"] === null, "unexpected_oracle");
    if (outcome === "accepted") accepted++;
    if (outcome === "abstained") abstained++;
  }
  requireTrue(pending.size === 0, "missing_results");
  return {
    version: 1,
    level,
    evidenceClass,
    revision: rev,
    cohort,
    resultDigest: structuredDigest("evaluation/results/v1", submission),
    acceptance: rate(accepted, total),
    abstained,
    required,
    domainOracle: level === "L3" ? rate(oraclePasses, total) : null,
    thresholdsMet: accepted >= required && (level !== "L3" || oraclePasses >= 90),
    promotionAuthorized: false,
  } as const;
}

export { scoreVerified } from "./evidence.ts";
export {
  prepareCapturedCohort,
  scoreCapturedCohort,
  ASPECTS,
  type CapturedContext,
} from "./captured.ts";
