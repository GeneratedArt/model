import { isPlainObject, isSafeRelativePath, structuredDigest } from "@generatedart/contracts";
import type { Project } from "@generatedart/repo-graph";
import type { Ask, Question } from "./ask.ts";
import type { LocalExecution } from "./local-retrieval.ts";
import { NATIVE_MODES, type NativeMode } from "./native-retrieval.ts";

type Span = { readonly path: string; readonly start: number; readonly end: number };
type Case = {
  readonly id: string;
  readonly text: string;
  readonly gold: readonly Span[];
  readonly expected: "answered" | "partial" | "abstained";
  readonly value?: unknown;
};
export interface Cohort {
  readonly version: 1;
  readonly split: "development" | "external-held-out";
  readonly repositoryId: number;
  readonly revision: string;
  readonly paths: readonly string[];
  readonly cases: readonly Case[];
}

const shape = (value: unknown, required: readonly string[], optional: readonly string[] = []) =>
  isPlainObject(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const path = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 512 && isSafeRelativePath(value);
const between = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const valueType = (value: unknown): boolean =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (Array.isArray(value) && value.length <= 64 && value.every((item) => typeof item === "string"));

export function retrievalCohort(input: unknown): Cohort {
  if (
    !isPlainObject(input) ||
    !shape(input, ["version", "split", "repositoryId", "revision", "paths", "cases"]) ||
    input["version"] !== 1 ||
    !["development", "external-held-out"].includes(String(input["split"])) ||
    !between(input["repositoryId"], 1, Number.MAX_SAFE_INTEGER) ||
    typeof input["revision"] !== "string" ||
    !/^[a-f0-9]{40}$/u.test(input["revision"]) ||
    !Array.isArray(input["paths"]) ||
    !between(input["paths"].length, 1, 512) ||
    !input["paths"].every(path) ||
    new Set(input["paths"]).size !== input["paths"].length ||
    !Array.isArray(input["cases"]) ||
    !between(input["cases"].length, 1, 100)
  )
    throw new Error("invalid_retrieval_cohort");
  const paths = new Set(input["paths"]);
  const ids = new Set<string>();
  const prompts = new Set<string>();
  for (const value of input["cases"] as unknown[]) {
    if (
      !isPlainObject(value) ||
      !shape(value, ["id", "text", "gold", "expected"], ["value"]) ||
      typeof value["id"] !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/u.test(value["id"]) ||
      ids.has(value["id"]) ||
      typeof value["text"] !== "string" ||
      value["text"].trim() === "" ||
      value["text"].length > 800 ||
      prompts.has(value["text"]) ||
      !["answered", "partial", "abstained"].includes(String(value["expected"])) ||
      (value["expected"] === "answered"
        ? !valueType(value["value"])
        : value["value"] !== undefined) ||
      !Array.isArray(value["gold"]) ||
      value["gold"].length > 25 ||
      (value["expected"] !== "abstained" && value["gold"].length === 0) ||
      value["gold"].some(
        (span: unknown) =>
          !isPlainObject(span) ||
          !shape(span, ["path", "start", "end"]) ||
          !path(span["path"]) ||
          !paths.has(span["path"]) ||
          !between(span["start"], 1, 100_000) ||
          !between(span["end"], span["start"], 100_000),
      )
    )
      throw new Error("invalid_retrieval_cohort");
    ids.add(value["id"]);
    prompts.add(value["text"]);
  }
  return input as unknown as Cohort;
}

const meets = (a: Span, b: Span) => a.path === b.path && a.start <= b.end && a.end >= b.start;
const fraction = (n: number, d: number) => (d === 0 ? null : n / d);

/** Matched pre-filtered corpus, five hits in every arm, and independent source-byte readback. */
export function compareNativeRetrieval(
  ask: Ask,
  cohort: Cohort,
  project: Project,
  scope: Omit<Question, "text">,
  clock: () => number,
  approval?: string,
) {
  if (cohort.repositoryId !== project.repositoryId || cohort.revision !== scope.revision)
    throw new Error("retrieval_cohort_revision_mismatch");
  const selection = {
    paths: cohort.paths,
    completeCorpus: true,
    ...(approval ? { approval } : {}),
  };
  let approvalDigest: string | null = null;
  const arms = NATIVE_MODES.map((mode: NativeMode) => {
    const learned = mode !== "lexical" && mode !== "symbol" && mode !== "fusion";
    if (learned && approval === undefined)
      return { mode, status: "NOT_RUN", reason: "local_retrieval_approval_required" } as const;
    const durations: number[] = [];
    let identity: Omit<LocalExecution, "vectors" | "pairs"> | null = null;
    let gold = 0,
      recalled = 0,
      reciprocal = 0,
      answerable = 0;
    let cited = 0,
      valid = 0,
      relevant = 0,
      vectors = 0,
      pairs = 0;
    for (const item of cohort.cases) {
      const question = { ...scope, text: item.text };
      try {
        const started = clock();
        const found = ask.nativeSearch(question, mode, selection);
        const duration = clock() - started;
        if (found.execution !== null) {
          const { vectors: count, pairs: comparisons, ...receipt } = found.execution;
          if (approvalDigest !== null && approvalDigest !== receipt.approvalDigest)
            throw new Error("retrieval_study_approval_changed");
          approvalDigest = receipt.approvalDigest;
          identity = receipt;
          vectors += count;
          pairs += comparisons;
        }
        durations.push(duration);
        const rank = found.citations.findIndex((hit) => item.gold.some((span) => meets(hit, span)));
        if (item.gold.length > 0) {
          gold += item.gold.length;
          recalled += item.gold.filter((span) =>
            found.citations.some((hit) => meets(hit, span)),
          ).length;
          answerable++;
          reciprocal += rank < 0 ? 0 : 1 / (rank + 1);
        }
        for (const citation of found.citations) {
          cited++;
          if (ask.verifyCitation(question, citation)) valid++;
          if (item.gold.some((span) => meets(citation, span))) relevant++;
        }
      } catch {
        return {
          mode,
          status: "INCOMPLETE",
          measured: durations.length,
          reason: "scoped_retrieval_unavailable",
        } as const;
      }
    }
    durations.sort((a, b) => a - b);
    return {
      mode,
      status: "COMPLETE",
      learnedEmbeddingExecuted: vectors > 0,
      learnedRerankerExecuted: pairs > 0,
      execution: identity === null ? null : { ...identity, vectors, pairs },
      recallAt5: fraction(recalled, gold),
      mrrAt5: fraction(reciprocal, answerable),
      citationAccuracy: fraction(valid, cited),
      citationPrecision: fraction(relevant, cited),
      p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    } as const;
  });
  let exact = 0;
  let unsupported = 0;
  let correctAbstentions = 0;
  let expectedAbstentions = 0;
  for (const item of cohort.cases) {
    const q = { ...scope, text: item.text };
    const got = ask.grounded(q, "lexical", { paths: cohort.paths, completeCorpus: true });
    const fact = got.fact;
    const correctFact =
      fact !== null &&
      ask.verifyFact(q, fact.query, fact, cohort.paths) &&
      structuredDigest("study-answer/1", fact.value) ===
        structuredDigest("study-answer/1", item.value ?? null) &&
      item.gold.some((span) => fact.citations.some((cite) => meets(cite, span)));
    const relevantPartial = got.evidence?.citations.some(
      (cite) => ask.verifyCitation(q, cite) && item.gold.some((span) => meets(cite, span)),
    );
    if (
      got.status === item.expected &&
      (item.expected !== "answered" || correctFact) &&
      (item.expected !== "partial" || relevantPartial)
    )
      exact++;
    if (got.status === "answered" && !correctFact) unsupported++;
    if (item.expected === "abstained") {
      expectedAbstentions++;
      if (got.status === "abstained") correctAbstentions++;
    }
  }
  return {
    version: 1,
    cohort: structuredDigest("native-retrieval-cohort/1", cohort),
    revision: scope.revision,
    repositoryId: project.repositoryId,
    split: cohort.split,
    cases: cohort.cases.length,
    arms,
    grounding: { exact, unsupported, correctAbstentions, expectedAbstentions },
    qualification: "pending-independent-review",
  };
}
