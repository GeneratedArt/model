import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { ConnectorError } from "../../core/contracts/index.ts";
import { type Scorecard, scorecardDigest } from "../../supervision/autonomy/gates.ts";
import { byWords, scoreChoices } from "./choice.ts";
import { CONNECTOR, revisionsOf, runCase, type Subject } from "./subject.ts";
import {
  type Measurement,
  parseSuite,
  type Result,
  type Run,
  score,
  type Scored,
  type Suite,
} from "./suite.ts";

/** Fixed questions that everybody can read, so they show regressions and not generalisation. */
export const PUBLIC_SUITE = "connector-public/v1";

let loaded: Suite | undefined;
export function publicSuite(): Suite {
  const file = new URL("fixtures/corpus.v1.json", import.meta.url);
  loaded ??= parseSuite(JSON.parse(readFileSync(file, "utf8")));
  return loaded;
}

export interface Limits {
  readonly seed: number;
  readonly caseMs: number;
  /** Cases left when it is used up are skipped, and so missing. */
  readonly requests: number;
}
export const LIMITS: Limits = { seed: 1, caseMs: 60_000, requests: 5_000 };

export interface Spread {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

/** Counts and sizes. None of it says which cases were wrong, so it can leave a private suite. */
export interface Report {
  readonly suite: { readonly ref: string; readonly digest: string; readonly cases: number };
  readonly revision: string;
  readonly limits: Limits;
  readonly states: Readonly<Record<Result["state"], number>>;
  /** By tool, so that a tool with many questions cannot hide one that fails. */
  readonly byTool: Readonly<Record<string, { cases: number; right: number; missing: number }>>;
  readonly totals: {
    readonly requests: number;
    readonly pages: number;
    readonly faulted: number;
    readonly responseBytes: number;
    readonly answerBytes: number;
  };
  /** Virtual time, with 20 ms for each response. It counts waits and round trips. */
  readonly virtualMs: Spread;
  /** The fewest shared words that find the right tool. Not a measurement of a model. */
  readonly lexicalToolChoice: Pick<Measurement, "numerator" | "denominator">;
  /** Money. The mock has no prices, so it is unknown and not zero. */
  readonly costPerAnswer: null;
  readonly unknown: Readonly<Record<string, string>>;
}

/** Depends on the machine, so it is kept apart and has no place in a digest. */
export interface Observed {
  readonly wallMs: number;
  readonly wallMsPerCase: Spread;
  readonly peakHeapBytes: number;
}

/** What this suite cannot show, and why. */
const UNKNOWN: Readonly<Record<string, string>> = {
  tool_selection: "needs a model, and hosted inference is not authorized",
  recall: "the independent labels for #91 do not exist yet",
  false_positives: "the independent labels for #91 do not exist yet",
  isolated_trials: "no development environment is authorized",
  rehearsals: "no supervised rehearsal took place",
  receipts: "no supervised rehearsal took place",
  bad_approvals_blocked: "covered by the recovery and access suites, not by cases here",
  shadow_days: "nothing ran beside real operations",
  correct_proposals: "nothing ran beside real operations",
  stop_restore_drills: "no supervised drill took place",
  severe_regressions: "nothing ran beside real operations",
  live_deployment: "no live deployment is authorized",
  cost_per_operation: "the mock has no prices",
};

export interface Evaluation {
  readonly card: Scorecard;
  readonly report: Report;
  readonly observed: Observed;
  readonly results: readonly Result[];
  readonly scored: Scored;
}

export function spread(values: readonly number[]): Spread {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (share: number): number => sorted[Math.ceil(sorted.length * share) - 1] ?? 0;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1) ?? 0 };
}

export interface Request {
  /** `connector-public/v1`, or a private suite that the caller read. */
  readonly suiteRef: string | Suite;
  /** The commit that is checked out. The caller vouches for it; the command line looks it up. */
  readonly revision: string;
}

/** The digest that a suite brings along is a claim. The card must name the cases that ran. */
function checked(given: Suite): Suite {
  const suite = parseSuite({ schemaVersion: 1, ref: given.ref, cases: given.cases });
  if (suite.digest !== given.digest)
    throw new ConnectorError("invalid_request", "/suiteRef: the digest belongs to other cases");
  return suite;
}

/**
 * Runs a suite against the connector on the mock and writes a scorecard. It has no way to reach a
 * real account. The card has no reviewer: somebody else has to sign its digest.
 */
export async function evaluateConnector(
  { suiteRef, revision }: Request,
  options: {
    readonly subject?: Subject;
    readonly limits?: Limits;
    readonly signal?: AbortSignal;
  } = {},
): Promise<Evaluation> {
  const { subject = CONNECTOR, limits = LIMITS, signal } = options;
  if (!/^[0-9a-f]{40}$/.test(revision))
    throw new ConnectorError("invalid_request", "/revision: needs a full commit");
  const suite = typeof suiteRef === "string" ? named(suiteRef) : checked(suiteRef);

  const results: Result[] = [];
  const wall: number[] = [];
  const begun = performance.now();
  let [used, peak] = [0, 0];
  for (const one of suite.cases) {
    const { id } = one;
    if (signal?.aborted === true) {
      results.push({ id, state: "cancelled", reason: "cancelled" });
      continue;
    }
    if (used >= limits.requests) {
      results.push({ id, state: "skipped", reason: "request_limit" });
      continue;
    }
    const start = performance.now();
    const result = await runCase(subject, one, limits);
    wall.push(performance.now() - start);
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    if ("cost" in result) used += result.cost.requests;
    results.push(result);
  }

  const run: Run = { suite: suite.digest, evidenceClass: "mock", results };
  const scored = score(suite, run);
  const base = {
    schemaVersion: 1,
    evidenceClass: "mock",
    suite: { ref: suite.ref, digest: suite.digest, cases: suite.cases.length },
    revision,
    ...revisionsOf(subject),
    metrics: scored.measurements,
    unmeasured: Object.keys(UNKNOWN).sort(),
  } as const;
  const card: Scorecard = { ...base, reviewer: null, digest: scorecardDigest(base) };
  const report = await describe(suite, scored, results, { subject, limits, revision });
  return {
    ...{ card, report, results, scored },
    observed: {
      wallMs: performance.now() - begun,
      wallMsPerCase: spread(wall),
      peakHeapBytes: peak,
    },
  };
}

function named(ref: string): Suite {
  if (ref !== PUBLIC_SUITE) throw new ConnectorError("invalid_request", "/suiteRef: unknown");
  return publicSuite();
}

async function describe(
  suite: Suite,
  scored: Scored,
  results: readonly Result[],
  facts: { subject: Subject; limits: Limits; revision: string },
): Promise<Report> {
  const states = { answered: 0, failed: 0, skipped: 0, cancelled: 0, timed_out: 0 };
  for (const { state } of results) states[state]++;
  const wrong = new Set(scored.wrong);
  const missing = new Set(scored.missing);
  const byTool: Record<string, { cases: number; right: number; missing: number }> = {};
  for (const { id, tool } of suite.cases) {
    const count = (byTool[tool] ??= { cases: 0, right: 0, missing: 0 });
    count.cases++;
    if (missing.has(id)) count.missing++;
    else if (!wrong.has(id)) count.right++;
  }
  const costs = results.flatMap((result) => ("cost" in result ? [result.cost] : []));
  const sum = (key: "requests" | "pages" | "faulted" | "responseBytes" | "answerBytes"): number =>
    costs.reduce((total, cost) => total + cost[key], 0);
  const { measurement } = await scoreChoices(suite, [...facts.subject.tools.values()], byWords);
  return {
    suite: { ref: suite.ref, digest: suite.digest, cases: suite.cases.length },
    ...{ revision: facts.revision, limits: facts.limits, states, byTool },
    totals: {
      requests: sum("requests"),
      pages: sum("pages"),
      faulted: sum("faulted"),
      responseBytes: sum("responseBytes"),
      answerBytes: sum("answerBytes"),
    },
    virtualMs: spread(costs.map(({ elapsedMs }) => elapsedMs)),
    lexicalToolChoice: {
      numerator: measurement.numerator,
      denominator: measurement.denominator,
    },
    costPerAnswer: null,
    unknown: UNKNOWN,
  };
}
