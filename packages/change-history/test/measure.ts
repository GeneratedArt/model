import { importHistory, type Observation } from "../src/history.ts";

const changes: Observation[] = Array.from({ length: 1000 }, (_, i) => ({
  repositoryId: 52,
  number: i + 1,
  base: "a".repeat(40),
  head: "b".repeat(40),
  merged: "c".repeat(40),
  parents: ["a".repeat(40), "b".repeat(40)],
  disposition: "merged",
  at: "2026-03-01T00:00:00.000Z",
  changes: [{ path: `files/source-${i}.py`, before: null, after: "d".repeat(40) }],
  issues: [],
  attempts: [],
  reviewRef: null,
}));
const page = (rows: readonly Observation[]) => [{ cursor: null, next: null, rows }];
const before = importHistory(52, [], page(changes.slice(0, 999)));
let start = performance.now();
const cold = importHistory(52, [], page(changes));
const coldMs = performance.now() - start;
start = performance.now();
const update = importHistory(52, before.rows, page(changes.slice(-1)));
const incrementalMs = performance.now() - start;
if (cold.digest !== update.digest) throw new Error("history replay mismatch");
console.log(
  JSON.stringify({
    evidenceClass: "synthetic",
    size: changes.length,
    coldMs,
    incrementalMs,
    digest: cold.digest,
    maxRssKiB: process.resourceUsage().maxRSS,
  }),
);
