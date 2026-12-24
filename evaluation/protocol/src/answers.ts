import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ContractError, isSafeRelativePath, structuredDigest } from "@generatedart/contracts";
import type { CohortManifest } from "./cohort.ts";
import {
  bool,
  code,
  digest,
  either,
  type Infer,
  int,
  list,
  num,
  nullable,
  obj,
  oneOf,
  revision,
  str,
  unique,
} from "./shape.ts";

const text = str(/^[^\0]{1,2000}$/s, "text of 1 to 2000 characters");
const expected = obj({
  /** true when the evidence cannot answer the question, so abstaining is the correct answer. */
  abstain: bool,
  facts: list(
    obj({
      id: code,
      value: either(text, num(-1e15, 1e15)),
      /** Absolute tolerance for a number. null for text, which must match exactly once trimmed. */
      tolerance: nullable(num(0, 1e15)),
    }),
    0,
    20,
  ),
  /** Any one of these locations supports the answer. */
  citations: list(obj({ path: text, revision, startLine: int(1), endLine: int(1), digest }), 0, 20),
});
const entry = obj({
  itemId: code,
  salt: str(/^[0-9a-f]{64}$/, "a 32-byte salt"),
  /** A random marker. Finding it anywhere the candidate can read proves a leak. */
  canary: str(/^canary-[0-9a-f]{32}$/, "a canary"),
  expected,
});
const answerKey = obj({
  schema: oneOf("AnswerKey"),
  version: oneOf(1),
  cohortId: code,
  entries: list(entry, 1, 1000),
});

export type Expected = Infer<typeof expected>;
export type AnswerEntry = Infer<typeof entry>;
export type AnswerKey = Infer<typeof answerKey>;

/** The salt stops someone from confirming a guessed answer against the public commitment. */
export const commitAnswer = (answer: AnswerEntry) =>
  structuredDigest("evaluation-answer/v1", answer);

export function newAnswerEntry(itemId: string, value: Expected): AnswerEntry {
  return {
    itemId,
    salt: randomBytes(32).toString("hex"),
    canary: `canary-${randomBytes(16).toString("hex")}`,
    expected: value,
  };
}

export function parseAnswerKey(value: unknown, cohort: CohortManifest): AnswerKey {
  const key = answerKey.check(value, "");
  unique(key.entries, (e) => e.itemId, "/entries");
  key.entries.forEach((e, i) => {
    const at = `/entries/${i}/expected`;
    const { abstain, facts, citations } = e.expected;
    unique(facts, (f) => f.id, `${at}/facts`);
    if (abstain ? facts.length + citations.length > 0 : facts.length * citations.length === 0) {
      throw new ContractError(
        "semantic_violation",
        "an answer has facts and citations, or it abstains",
        at,
      );
    }
    for (const fact of facts) {
      if ((typeof fact.value === "number") !== (fact.tolerance !== null)) {
        throw new ContractError("semantic_violation", "only numbers have a tolerance", at);
      }
    }
    if (citations.some((c) => !isSafeRelativePath(c.path) || c.endLine < c.startLine)) {
      throw new ContractError("semantic_violation", "citation is malformed", at);
    }
  });
  const commitments = new Map(cohort.items.map((i) => [i.id, i.answerCommitment]));
  if (
    key.cohortId !== cohort.id ||
    key.entries.length !== cohort.items.length ||
    key.entries.some((e) => commitments.get(e.itemId) !== commitAnswer(e))
  ) {
    throw new ContractError("digest_mismatch", "answer key does not match its commitments");
  }
  return key;
}

export interface KeyReader {
  id: string;
  role: string;
}

/**
 * Opens a private key for a verifier. Refuses a key inside any Git work tree, one that other users
 * can read, and any CI environment. The principal is asserted by the caller and not authenticated.
 */
export function openAnswerKey(
  path: string,
  cohort: CohortManifest,
  reader: KeyReader,
  options: { candidates: string[]; env?: Record<string, string | undefined> },
): AnswerKey {
  const refuse = (why: string): never => {
    throw new ContractError("classification_violation", why);
  };
  const env = options.env ?? process.env;
  if (env["CI"] !== undefined || env["GITHUB_ACTIONS"] !== undefined) {
    refuse("answer keys are never opened in CI");
  }
  if (reader.role !== "verifier") refuse("only a verifier opens an answer key");
  if (options.candidates.includes(reader.id)) refuse("a candidate cannot open its own key");
  const real = realpathSync(resolve(path));
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) refuse("answer key is inside a Git work tree");
    if (dir === dirname(dir)) break;
  }
  if ((statSync(real).mode & 0o077) !== 0) refuse("answer key is readable by other users");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(real, "utf8"));
  } catch {
    // The parser's message quotes its input, so it is not passed on.
    throw new ContractError("invalid_json", "answer key is not valid JSON");
  }
  return parseAnswerKey(value, cohort);
}

const sourceName = str(/^.{1,500}$/s, "a source name");
export const leakReportShape = obj({
  /** The cohort and the frozen configuration that this check is about. */
  cohortDigest: digest,
  configDigest: digest,
  /** What was searched. An empty list is not a clean result. */
  sources: list(sourceName),
  leaks: list(
    obj({ itemId: code, source: sourceName, kind: oneOf("canary", "salt", "value") }),
    0,
    1_000_000,
  ),
  /** Items whose answers are too short or numeric to search for. Not evidence of no leak. */
  valuesNotSearchable: list(code),
});
export type LeakReport = Infer<typeof leakReportShape>;

const MIN_SEARCHABLE = 16;
const squash = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Looks for private material in everything a candidate can read: prompts, retrieved text, memory,
 * tool output. A distinctive expected value counts as a leak only outside the cited source, so pass
 * the candidate's inputs and memory here and not the repository itself.
 */
export function findLeaks(
  key: AnswerKey,
  about: { cohortDigest: string; configDigest: string },
  visible: { source: string; text: string }[],
): LeakReport {
  const leaks: LeakReport["leaks"] = [];
  const valuesNotSearchable: string[] = [];
  const prepared = visible.map((v) => ({ source: v.source, text: squash(v.text) }));
  for (const e of key.entries) {
    const values = e.expected.facts
      .map((f) => (typeof f.value === "string" ? squash(f.value) : ""))
      .filter((v) => v.length >= MIN_SEARCHABLE);
    if (values.length < e.expected.facts.length) valuesNotSearchable.push(e.itemId);
    for (const { source, text: body } of prepared) {
      if (body.includes(e.canary)) leaks.push({ itemId: e.itemId, source, kind: "canary" });
      if (body.includes(e.salt)) leaks.push({ itemId: e.itemId, source, kind: "salt" });
      if (values.some((v) => body.includes(v))) {
        leaks.push({ itemId: e.itemId, source, kind: "value" });
      }
    }
  }
  const { cohortDigest, configDigest } = about;
  const sources = visible.map((v) => v.source);
  return { cohortDigest, configDigest, sources, leaks, valuesNotSearchable };
}
