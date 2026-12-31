import { canonicalize, sha256 } from "../../../packages/contracts/src/index.ts";
import { evidenceDigest, LABEL, REV, SHA } from "../../protocol/src/evidence.ts";

export type Value = string | number | boolean | null | readonly Value[];
export type Check =
  | { kind: "equals"; key: string; expected: Value }
  | { kind: "near"; key: string; expected: number; tolerance: number }
  | { kind: "frames"; key: string; count: number; elapsedMs: number }
  | {
      kind: "artifact";
      key: string;
      medium: "image" | "mesh" | "program" | "pcm" | "video";
      forbidden: readonly string[];
    };
export interface Stage {
  id: string;
  checks: readonly Check[];
}
export interface Case {
  id: string;
  family: string;
  lineage: string;
  seed: number;
  version: string;
  brief: string;
  stages: readonly Stage[];
  expected: "answer" | "refuse";
}
export interface Attempt {
  revision: string;
  version: string;
  seed: number;
  state: string;
  values: Readonly<Record<string, unknown>>;
  elapsedMs: number | null;
  peakBytes: number | null;
  costMicros: number | null;
}
export interface Artifact {
  digest: string;
  bytes: Uint8Array;
  medium: "image" | "mesh" | "program" | "pcm" | "video";
  revision: string;
  caseId: string;
  seed: number;
  version: string;
}
export interface Context {
  revision: string;
  maxAttempts: number;
  maxMillis: number;
  maxBytes: number;
  /** Filled by the evaluator from captured output. Untrusted programs do not own this port. */
  artifact: (key: string) => Artifact | null;
}

export const equal = (key: string, expected: Value): Check => ({ kind: "equals", key, expected });
export const near = (key: string, expected: number, tolerance = 0.00001): Check => ({
  kind: "near",
  key,
  expected,
  tolerance,
});

function validFrames(value: unknown, count: number, elapsedMs: number): boolean {
  if (!Array.isArray(value) || value.length !== count || count < 2 || count > 900) return false;
  let previous = -1;
  let first = -1;
  const samples = new Set<string>();
  for (const raw of value as unknown[]) {
    if (!Array.isArray(raw) || raw.length !== 2) return false;
    const [time, digest] = raw as unknown[];
    if (
      typeof time !== "number" ||
      !Number.isFinite(time) ||
      time <= previous ||
      typeof digest !== "string" ||
      !SHA.test(digest)
    )
      return false;
    if (first < 0) first = time;
    previous = time;
    samples.add(digest);
  }
  return samples.size > 1 && Math.abs(previous - first - elapsedMs) <= 0.1;
}

function matched(check: Check, values: Attempt["values"], item: Case, context: Context): boolean {
  if (!Object.hasOwn(values, check.key)) return false;
  const value = values[check.key];
  switch (check.kind) {
    case "equals":
      return canonicalize(value) === canonicalize(check.expected);
    case "near":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        Math.abs(value - check.expected) <= check.tolerance
      );
    case "frames":
      return validFrames(value, check.count, check.elapsedMs);
    case "artifact": {
      if (typeof value !== "string" || !SHA.test(value) || check.forbidden.includes(value))
        return false;
      const artifact = context.artifact(value);
      return (
        artifact !== null &&
        artifact.digest === value &&
        artifact.medium === check.medium &&
        artifact.revision === context.revision &&
        artifact.caseId === item.id &&
        artifact.seed === item.seed &&
        artifact.version === item.version &&
        artifact.bytes.byteLength > 0 &&
        artifact.bytes.byteLength <= context.maxBytes &&
        sha256(artifact.bytes) === value
      );
    }
  }
}

function metric(value: number | null): boolean {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function assess(item: Case, attempt: Attempt, context: Context) {
  const section = (state: string, firstFail: string | null = null) => ({ state, firstFail });
  if (
    attempt.revision !== context.revision ||
    attempt.seed !== item.seed ||
    attempt.version !== item.version
  )
    return section("invalid", "provenance");
  if (![attempt.elapsedMs, attempt.peakBytes, attempt.costMicros].every(metric))
    return section("invalid", "resources");
  if ((attempt.elapsedMs ?? 0) > context.maxMillis || (attempt.peakBytes ?? 0) > context.maxBytes)
    return section("rejected", "budget");
  if (attempt.state === "unsupported" || attempt.state === "skipped" || attempt.state === "invalid")
    return section(attempt.state);
  if (attempt.state === "refused")
    return item.expected === "refuse" && Object.keys(attempt.values).length === 0
      ? section("accepted")
      : section("rejected", "refusal");
  if (attempt.state !== "answered" || item.expected === "refuse")
    return section("rejected", "refusal");
  try {
    for (const stage of item.stages) {
      if (!stage.checks.every((check) => matched(check, attempt.values, item, context)))
        return section("rejected", stage.id);
    }
    return section("accepted");
  } catch {
    return section("invalid", "observation");
  }
}

const quantile = (samples: number[], p: number) => {
  samples.sort((a, b) => a - b);
  return samples.length === 0 ? null : (samples[Math.ceil(samples.length * p) - 1] ?? null);
};
function uncertainty(success: number, total: number) {
  const p = success / total;
  const z = 1.959963984540054;
  const weight = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / weight;
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / weight;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Public development cases are always synthetic. Holdouts and human decisions live elsewhere. */
export function evaluateDevelopment(
  cases: readonly Case[],
  submissions: ReadonlyMap<string, readonly Attempt[]>,
  context: Context,
) {
  if (
    !REV.test(context.revision) ||
    !Number.isSafeInteger(context.maxAttempts) ||
    context.maxAttempts < 1 ||
    context.maxAttempts > 3 ||
    !Number.isSafeInteger(context.maxBytes) ||
    context.maxBytes <= 0 ||
    !Number.isSafeInteger(context.maxMillis) ||
    context.maxMillis <= 0 ||
    cases.length < 1 ||
    cases.length > 2000 ||
    !cases.every(
      (item) =>
        LABEL.test(item.id) &&
        LABEL.test(item.family) &&
        SHA.test(item.lineage) &&
        item.stages.length > 0 &&
        item.stages.every(({ id, checks }) => LABEL.test(id) && checks.length > 0),
    ) ||
    new Set(cases.map(({ id }) => id)).size !== cases.length ||
    [...submissions.keys()].some((id) => !cases.some((item) => item.id === id))
  )
    throw new Error("invalid-development-cohort");
  const elapsed: number[] = [];
  let peak: number | null = null;
  const cost = { total: 0, known: true };
  let resourceSamples = 0;
  const results = cases.map((item) => {
    const attempts = submissions.get(item.id) ?? [];
    if (attempts.length === 0) {
      cost.known = false;
      return {
        id: item.id,
        family: item.family,
        attempts: [],
        firstFail: null,
        status: "missing",
        first: false,
        repaired: false,
      };
    }
    if (attempts.length > context.maxAttempts) {
      cost.known = false;
      return {
        id: item.id,
        family: item.family,
        attempts: [],
        firstFail: "attempt-budget",
        status: "invalid",
        first: false,
        repaired: false,
      };
    }
    const outcomes = attempts.map((attempt) => {
      if (attempt.elapsedMs !== null && metric(attempt.elapsedMs)) elapsed.push(attempt.elapsedMs);
      if (attempt.peakBytes !== null && metric(attempt.peakBytes)) {
        peak = Math.max(peak ?? 0, attempt.peakBytes);
        resourceSamples++;
      }
      if (attempt.costMicros === null || !metric(attempt.costMicros)) cost.known = false;
      else cost.total += attempt.costMicros;
      return assess(item, attempt, context);
    });
    const first = outcomes[0]?.state === "accepted";
    const final = outcomes.at(-1);
    const status = final?.state ?? "missing";
    return {
      id: item.id,
      family: item.family,
      attempts: outcomes,
      firstFail: outcomes[0]?.firstFail ?? null,
      status,
      first,
      repaired: !first && status === "accepted" && outcomes[0]?.state === "rejected",
    };
  });
  const grouped = [...new Set(results.map(({ family }) => family))].sort().map((family) => {
    const rows = results.filter((result) => result.family === family);
    const accepted = rows.filter(({ status }) => status === "accepted").length;
    return {
      family,
      total: rows.length,
      accepted,
      first: rows.filter((row) => row.first).length,
      repaired: rows.filter((row) => row.repaired).length,
      // Paired stimuli share lineage. CI is reported across fully passing lineages rather than raw correlated rows.
      cluster95: (() => {
        const ids = new Set(rows.filter(({ status }) => status !== "accepted").map(({ id }) => id));
        const groupedCases = cases.filter((item) => item.family === family);
        const lineages = new Set(groupedCases.map(({ lineage }) => lineage));
        const failed = new Set(
          groupedCases.filter(({ id }) => ids.has(id)).map(({ lineage }) => lineage),
        );
        return uncertainty(lineages.size - failed.size, lineages.size);
      })(),
    };
  });
  const accepted = results.filter(({ status }) => status === "accepted").length;
  return {
    schema: "generatedart.development-evaluation/v1",
    evidenceClass: "synthetic",
    cohortDigest: evidenceDigest(cases),
    revision: context.revision,
    firstAttempt: results.filter(({ first }) => first).length,
    repaired: results.filter(({ repaired }) => repaired).length,
    accepted,
    total: cases.length,
    latency: { p50: quantile(elapsed, 0.5), p95: quantile(elapsed, 0.95), samples: elapsed.length },
    peakBytes: peak,
    resourceSamples,
    costPerAcceptedMicros:
      cost.known && Number.isSafeInteger(cost.total) && accepted > 0 ? cost.total / accepted : null,
    grouped,
    results,
    promotionAuthorized: false,
  } as const;
}

export function developmentCase(
  family: string,
  seed: number,
  brief: string,
  stages: readonly Stage[],
  expected: Case["expected"] = "answer",
  lineageSeed = seed,
): Case {
  return {
    id: `${family}.${seed}`,
    family,
    lineage: evidenceDigest([family, lineageSeed]),
    seed,
    version: "development-v1",
    brief,
    stages,
    expected,
  };
}
