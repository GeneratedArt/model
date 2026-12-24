import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CohortItem,
  type CohortManifest,
  type ItemResult,
  Result,
} from "@generatedart/evaluation-protocol";

export type Draft = Omit<
  ItemResult,
  | "schema"
  | "version"
  | "cohortDigest"
  | "itemId"
  | "subject"
  | "evidenceClass"
  | "digest"
  | "candidate"
>;

/** Runs one item and returns what it observed. It never sees the answer key. */
export type Execute = (item: CohortItem) => Promise<Draft>;

export interface HarnessOptions {
  cohort: CohortManifest;
  candidate: ItemResult["candidate"];
  /** Holds one started marker and one result per item. Keep it outside the checkout. */
  directory: string;
  /** null when no authorized infrastructure exists. Every item is then recorded as not run. */
  execute: Execute | null;
  now?: () => Date;
}

const empty = (
  status: "not_run" | "error",
  reasonCode: string,
  startedAt: string | null,
): Draft => ({
  status,
  reasonCode,
  attempts: status === "not_run" ? 0 : 1,
  startedAt,
  outputDigest: null,
  checks: [],
  oracle: null,
  review: null,
  violations: [],
  criticalRegression: null,
  activeMs: null,
  reviewMs: null,
  costMicros: null,
  receiptDigest: null,
});

/**
 * Runs a cohort one item at a time and can be stopped and resumed. An item that started and left no
 * result is an error and is not tried again, because a retry until success is not one attempt.
 */
export async function runCohort(options: HarnessOptions): Promise<ItemResult[]> {
  const { cohort, candidate, directory, execute } = options;
  const now = options.now ?? (() => new Date());
  const seal = (item: CohortItem, draft: Draft): ItemResult =>
    Result.seal({
      ...draft,
      schema: "ItemResult",
      version: 1,
      cohortDigest: cohort.digest,
      itemId: item.id,
      subject: item.subject,
      evidenceClass: cohort.evidenceClass,
      candidate,
    });
  if (execute === null) {
    return cohort.items.map((i) => seal(i, empty("not_run", "no_authorized_infrastructure", null)));
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const results: ItemResult[] = [];
  for (const [index, item] of cohort.items.entries()) {
    // Named by position, so an item id never becomes part of a path.
    const resultPath = join(directory, `${index}.result.json`);
    const startedPath = join(directory, `${index}.started`);
    if (existsSync(resultPath)) {
      const saved = Result.parse(JSON.parse(readFileSync(resultPath, "utf8")));
      if (
        saved.cohortDigest !== cohort.digest ||
        saved.itemId !== item.id ||
        saved.candidate.id !== candidate.id ||
        saved.candidate.configDigest !== candidate.configDigest
      ) {
        throw new Error("the directory holds results of another run");
      }
      results.push(saved);
      continue;
    }
    let result: ItemResult;
    if (existsSync(startedPath)) {
      const text = readFileSync(startedPath, "utf8");
      // The process can die between creating the marker and writing the time.
      const startedAt = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text) ? text : null;
      result = seal(item, empty("error", "interrupted", startedAt));
    } else {
      const startedAt = now().toISOString();
      const marker = openSync(startedPath, "wx", 0o600);
      writeFileSync(marker, startedAt);
      closeSync(marker);
      try {
        result = seal(item, await execute(item));
      } catch {
        // The error text could hold private values, so only its place is kept.
        result = seal(item, empty("error", "executor_failed", startedAt));
      }
    }
    writeFileSync(resultPath, JSON.stringify(result), { flag: "wx", mode: 0o600 });
    results.push(result);
  }
  return results;
}
