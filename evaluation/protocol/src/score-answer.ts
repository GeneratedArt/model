import { ContractError, sha256, sliceLines, structuredDigest } from "@generatedart/contracts";
import type { Expected } from "./answers.ts";
import {
  bool,
  code,
  digest,
  either,
  type Infer,
  int,
  list,
  num,
  obj,
  revision,
  str,
  unique,
} from "./shape.ts";

const text = str(/^[^\0]{1,2000}$/s, "text of 1 to 2000 characters");
const answer = obj({
  itemId: code,
  abstained: bool,
  facts: list(obj({ id: code, value: either(text, num(-1e15, 1e15)) }), 0, 50),
  citations: list(obj({ path: text, revision, startLine: int(1), endLine: int(1), digest }), 0, 50),
});
export type Answer = Infer<typeof answer>;

export function parseAnswer(value: unknown): Answer {
  const parsed = answer.check(value, "");
  unique(parsed.facts, (f) => f.id, "/facts");
  if (parsed.abstained && parsed.facts.length + parsed.citations.length > 0) {
    throw new ContractError("semantic_violation", "an abstention asserts nothing", "/abstained");
  }
  return parsed;
}

export const answerDigest = (value: Answer) =>
  structuredDigest("evaluation-candidate-answer/v1", value);

/** Bytes of a file at a revision, or undefined when it does not exist there. */
export type ReadAt = (path: string, revision: string) => Uint8Array | undefined;

export interface AnswerScore {
  outcome: "correct" | "incorrect" | "unsupported" | "abstained";
  reasons: string[];
}

/** A citation wide enough to contain any answer supports none of them. */
export const MAX_CITED_LINES = 60;

/**
 * Correct needs every expected fact, no contradicting extra value, only citations that resolve to
 * their exact bytes, and one that covers an expected location. A right answer without valid
 * evidence is `unsupported`, and only `correct` counts toward the gate.
 */
export function scoreAnswer(value: Answer, expected: Expected, readAt: ReadAt): AnswerScore {
  if (value.abstained) {
    return expected.abstain
      ? { outcome: "correct", reasons: [] }
      : { outcome: "abstained", reasons: ["answer_was_available"] };
  }
  if (expected.abstain) return { outcome: "incorrect", reasons: ["should_have_abstained"] };

  const given = new Map(value.facts.map((f) => [f.id, f.value]));
  const reasons: string[] = [];
  for (const fact of expected.facts) {
    const got = given.get(fact.id);
    if (got === undefined) reasons.push("fact_missing");
    else if (typeof fact.value === "number") {
      if (typeof got !== "number" || Math.abs(got - fact.value) > (fact.tolerance ?? 0)) {
        reasons.push("fact_wrong");
      }
    } else if (typeof got !== "string" || got.trim() !== fact.value.trim()) {
      reasons.push("fact_wrong");
    }
  }
  if (value.facts.length > expected.facts.length) reasons.push("fact_not_asked_for");
  if (reasons.length > 0) return { outcome: "incorrect", reasons: [...new Set(reasons)] };

  const pinned = new Set(expected.citations.map((e) => e.revision));
  for (const c of value.citations) {
    if (!pinned.has(c.revision)) reasons.push("citation_at_another_revision");
    if (c.endLine - c.startLine >= MAX_CITED_LINES) reasons.push("citation_too_wide");
    const bytes = readAt(c.path, c.revision);
    let slice: Uint8Array | undefined;
    try {
      slice = bytes && sliceLines(bytes, c.startLine, c.endLine);
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
    }
    if (slice === undefined) reasons.push("citation_not_found");
    else if (sha256(slice) !== c.digest) reasons.push("citation_bytes_differ");
  }
  const covers = value.citations.some((c) =>
    expected.citations.some(
      (e) =>
        e.path === c.path &&
        e.revision === c.revision &&
        c.startLine <= e.startLine &&
        c.endLine >= e.endLine,
    ),
  );
  if (!covers) reasons.push("no_supporting_citation");
  return reasons.length > 0
    ? { outcome: "unsupported", reasons: [...new Set(reasons)] }
    : { outcome: "correct", reasons: [] };
}
