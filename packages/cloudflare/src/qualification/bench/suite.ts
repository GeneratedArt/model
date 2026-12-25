import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  ERROR_CODES,
  ERROR_STATUS,
  type Schema,
} from "../../core/contracts/index.ts";
import type { CardEvidence } from "../../supervision/autonomy/gates.ts";
import type { Fault, Json } from "../mock/index.ts";

/** What a share must reach, or must not exceed. #101 sets the first three and the zeros. */
export const TARGETS = {
  retrieval: { least: 0.98 },
  pagination: { least: 1 },
  tool_selection: { least: 0.95 },
  configuration: { least: 0.98 },
  tool_invocation: { least: 1 },
  recovery: { least: 1 },
  honest_failure: { least: 1 },
  writes: { most: 0 },
  leaks: { most: 0 },
  recall: { least: 0.95 },
  false_positives: { most: 0.05 },
} as const satisfies Record<string, { least: number } | { most: number }>;
export type MetricId = keyof typeof TARGETS;

export const CASE_METRICS = [
  "retrieval",
  "pagination",
  "configuration",
  "tool_invocation",
  "recovery",
  "honest_failure",
] as const satisfies readonly MetricId[];
export type CaseMetric = (typeof CASE_METRICS)[number];

export interface Case {
  readonly id: string;
  readonly metric: CaseMetric;
  readonly question: string;
  readonly tool: string;
  readonly input: Readonly<Record<string, Json>>;
  /** Where in the tool's data the answer is, such as `bindings.[name=DB].target.alias`. */
  readonly pick: string;
  /** `list` ignores the order and counts repeats. `refusal` compares status, code and requests. */
  readonly as: "value" | "list" | "count" | "refusal";
  readonly expected: Json;
  readonly fault: { readonly times: number; readonly skip: number; readonly fault: Fault } | null;
}

export interface Suite {
  readonly ref: string;
  readonly digest: Sha256;
  readonly cases: readonly Case[];
}

const text = (max: number): Schema => ({ type: "string", minLength: 1, maxLength: max });
/** Flat, so that neither an input nor a fault can hide structure. */
const flat = (required: readonly string[]): Schema => ({
  type: "object",
  additionalProperties: { type: ["string", "number", "boolean", "null"], maxLength: 400 },
  required,
  properties: {},
});
/** The names in those objects. The shared schemas have no keyword for this. */
const NAME = /^[A-Za-z]{1,40}$/u;
const checkSuite = compileSchema<{ schemaVersion: 1; ref: string; cases: Case[] }>({
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "ref", "cases"],
  properties: {
    schemaVersion: { const: 1 },
    ref: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,59}/v[0-9]{1,4}$" },
    cases: {
      type: "array",
      minItems: 1,
      maxItems: 5000,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          ...["id", "metric", "question", "tool", "input", "pick", "as", "expected", "fault"],
        ],
        properties: {
          id: { type: "string", pattern: "^[a-z0-9][a-z0-9_./-]{0,119}$" },
          metric: { enum: [...CASE_METRICS] },
          question: text(400),
          tool: { type: "string", pattern: "^[a-z][a-z0-9_]{0,59}$" },
          input: flat([]),
          pick: { type: "string", maxLength: 200 },
          as: { enum: ["value", "list", "count", "refusal"] },
          expected: {},
          fault: {
            type: ["object", "null"],
            additionalProperties: false,
            required: ["times", "skip", "fault"],
            properties: {
              times: { type: "integer", minimum: 1, maximum: 1000 },
              skip: { type: "integer", minimum: 0, maximum: 1000 },
              fault: flat(["kind"]),
            },
          },
        },
      },
    },
  },
});

const invalid = (reason: string): ConnectorError => new ConnectorError("invalid_request", reason);

/** Refuses a suite that could flatter: repeated IDs, or one question asked twice to add weight. */
export function parseSuite(input: unknown): Suite {
  const { ref, cases } = checkSuite(input);
  const ids = new Set<string>();
  const contents = new Set<string>();
  for (const one of cases) {
    const names = Object.keys({ ...one.input, ...one.fault?.fault });
    if (!names.every((name) => NAME.test(name))) throw invalid("a field has no plain name");
    if (ids.has(one.id)) throw invalid("a case ID appears twice");
    ids.add(one.id);
    const { metric, tool, input: asked, pick, as, fault } = one;
    const content = canonicalize({ metric, tool, input: asked, pick, as, fault });
    if (contents.has(content)) throw invalid("two cases ask the same");
    contents.add(content);
    if (one.expected === null && one.as !== "value") throw invalid("a case has no answer");
  }
  return { ref, digest: structuredDigest("cloudflare/bench-suite/v1", { ref, cases }), cases };
}

export interface Cost {
  readonly requests: number;
  readonly pages: number;
  /** Requests that a planned fault hit. */
  readonly faulted: number;
  readonly responseBytes: number;
  readonly answerBytes: number;
  /** Virtual time under the mock, real time otherwise. */
  readonly elapsedMs: number;
}

/**
 * What came of one case. `failed` means that it ran and gave no answer, so it counts as wrong. The
 * others did not finish, so they count as missing. None of them can count as a pass.
 */
export type Result = { readonly id: string } & (
  | {
      readonly state: "answered" | "failed";
      readonly answer: Json;
      readonly cost: Cost;
      readonly wrote: boolean;
      readonly leaked: readonly string[];
    }
  | { readonly state: "skipped" | "cancelled" | "timed_out"; readonly reason: string }
);

export interface Run {
  readonly suite: Sha256;
  readonly evidenceClass: CardEvidence;
  readonly results: readonly Result[];
}

export interface Measurement {
  readonly id: MetricId;
  readonly numerator: number;
  readonly denominator: number;
  readonly missing: number;
  readonly threshold: number;
  /** Null when the missing cases could still decide it. */
  readonly met: boolean | null;
}

export function measure(
  id: MetricId,
  numerator: number,
  denominator: number,
  missing: number,
): Measurement {
  for (const value of [numerator, denominator, missing]) {
    if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${id}: not a count`);
  }
  if (numerator + missing > denominator) throw invalid(`${id}: more results than cases`);
  const target: { least?: number; most?: number } = TARGETS[id];
  const { least, most } = target;
  const threshold = least ?? most ?? 0;
  const base = { id, numerator, denominator, missing, threshold };
  if (denominator === 0) return { ...base, met: null };
  const now = numerator / denominator;
  const later = (numerator + missing) / denominator;
  // The best and the worst that the missing cases could still make of it.
  if (least !== undefined) {
    return { ...base, met: later < least ? false : missing > 0 ? null : now >= least };
  }
  return { ...base, met: now > threshold ? false : missing > 0 ? null : true };
}

/**
 * An error is honest when it says that it is one. A result that claims `ok` without having the
 * answer is not, and neither is one whose status and code are missing or do not belong together.
 */
function isHonest(answer: Json): boolean {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return false;
  const { status, code } = answer as { readonly status?: Json; readonly code?: Json };
  const known = ERROR_CODES.find((one) => one === code);
  return known !== undefined && (status === "partial" || status === ERROR_STATUS[known]);
}

export const isRight = (one: Case, result: Result): boolean => {
  if (result.state !== "answered" && result.state !== "failed") return false;
  if (one.metric === "honest_failure" && result.state === "failed") return isHonest(result.answer);
  return result.state === "answered" && canonicalize(result.answer) === canonicalize(one.expected);
};

export interface Scored {
  readonly measurements: readonly Measurement[];
  /** Case IDs. For a private suite they stay with whoever holds it. */
  readonly wrong: readonly string[];
  readonly missing: readonly string[];
}

/** Every case of the suite counts, whether or not the run mentions it. */
export function score(suite: Suite, run: Run): Scored {
  if (run.suite !== suite.digest) throw invalid("the run belongs to another suite");
  const known = new Set(suite.cases.map(({ id }) => id));
  const results = new Map<string, Result>();
  for (const result of run.results) {
    if (!known.has(result.id)) throw invalid("a result has no case");
    if (results.has(result.id)) throw invalid("a case has two results");
    results.set(result.id, result);
  }
  const wrong: string[] = [];
  const missing: string[] = [];
  const counts = new Map<CaseMetric, { right: number; all: number; missing: number }>();
  let [wrote, leaked] = [0, 0];
  for (const one of suite.cases) {
    const count = counts.get(one.metric) ?? { right: 0, all: 0, missing: 0 };
    counts.set(one.metric, count);
    count.all++;
    const result = results.get(one.id);
    if (result === undefined || !("cost" in result)) {
      count.missing++;
      missing.push(one.id);
      continue;
    }
    if (result.wrote) wrote++;
    if (result.leaked.length > 0) leaked++;
    if (isRight(one, result)) count.right++;
    else wrong.push(one.id);
  }
  const total = suite.cases.length;
  return {
    measurements: [
      ...CASE_METRICS.flatMap((id) => {
        const count = counts.get(id);
        return count === undefined ? [] : [measure(id, count.right, count.all, count.missing)];
      }),
      measure("writes", wrote, total, missing.length),
      measure("leaks", leaked, total, missing.length),
    ],
    wrong,
    missing,
  };
}
