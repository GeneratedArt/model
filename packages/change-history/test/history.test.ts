import assert from "node:assert/strict";
import { test } from "node:test";
import { extract, link } from "../../../packages/repo-graph/src/index.ts";
import {
  importHistory,
  observation,
  symbolTimeline,
  timeline,
  type Observation,
} from "../src/history.ts";
import { workflowDrift } from "../src/drift.ts";

const base = "a".repeat(40),
  head = "b".repeat(40),
  merged = "c".repeat(40);
const blob = "d".repeat(40),
  newBlob = "e".repeat(40);
const changes = [
  { path: "src/old.py", before: blob, after: null },
  { path: "src/new.py", before: null, after: blob },
];
const old: Observation = {
  repositoryId: 52,
  number: 4,
  base,
  head,
  merged,
  parents: [base, head],
  disposition: "merged",
  at: "2026-01-03T00:00:00.000Z",
  changes,
  issues: [12, 12],
  attempts: [
    { run: 1, attempt: 1, head, outcome: "fail" },
    { run: 1, attempt: 2, head, outcome: "pass" },
  ],
  reviewRef: null,
};
const rejected: Observation = {
  ...old,
  number: 5,
  merged: null,
  parents: [],
  disposition: "rejected",
  reviewRef: "independent-review-receipt",
};
const page = (rows: readonly Observation[]) => ({ cursor: null, next: null, rows });

test("observations replay idempotently and rename keeps an exact prior blob", () => {
  const first = importHistory(52, [], [page([old, rejected])]);
  assert.equal(first.rows.length, 2);
  assert.deepEqual(first.rows[0]?.issues, [12]);
  assert.equal(importHistory(52, first.rows, [page([rejected, old])]).digest, first.digest);
  const related = timeline(first.rows, 52, "src/old.py");
  assert.deepEqual(
    related.map(({ disposition }) => disposition),
    ["merged", "rejected"],
  );
  assert.equal(related[0]?.rename, "src/new.py");
  assert.equal(related[0].revision, merged);
  assert.equal(related[1]?.revision, head);
});

test("partial pages, conflicting heads, unrelated repos and unsupported rejection fail closed", () => {
  assert.throws(
    () => importHistory(52, [], [{ cursor: null, next: "two", rows: [old] }]),
    /partial_history/,
  );
  assert.throws(
    () => importHistory(52, [old], [page([{ ...old, head: "0".repeat(40), attempts: [] }])]),
    /conflicting_history/,
  );
  assert.throws(() => observation(old, 53), /history_observation_refused/);
  assert.throws(() => observation({ ...rejected, reviewRef: null }, 52), /unverified_disposition/);
  assert.throws(() => observation({ ...old, merged: null }, 52), /unverified_merge/);
  assert.throws(
    () =>
      observation({ ...old, attempts: [{ run: 1, attempt: 2, head: base, outcome: "pass" }] }, 52),
    /attempt_refused/,
  );
});

test("a later attempt and revert stay distinct, and workflow absence reflects coverage", () => {
  const later = {
    ...old,
    number: 7,
    merged: "1".repeat(40),
    at: "2026-01-04T00:00:00.000Z",
    changes: [{ path: "src/new.py", before: blob, after: newBlob }],
  };
  const revert = {
    ...later,
    number: 8,
    merged: "2".repeat(40),
    at: "2026-01-05T00:00:00.000Z",
    changes: [{ path: "src/new.py", before: newBlob, after: blob }],
  };
  const report = importHistory(52, [], [page([old, later, revert])]);
  assert.deepEqual(
    timeline(report.rows, 52, "src/new.py").map((row) => row.after),
    [blob, newBlob, blob],
  );
  const before = link("site", [
    {
      path: "src/old.py",
      blob,
      source: "def old(): pass",
      facts: extract("src/old.py", "def old(): pass"),
    },
  ]);
  const after = link("site", [
    {
      path: "src/new.py",
      blob,
      source: "def old(): pass",
      facts: extract("src/new.py", "def old(): pass"),
    },
  ]);
  assert.ok(
    symbolTimeline(
      old,
      { repositoryId: 52, revision: base, graph: before },
      { repositoryId: 52, revision: merged, graph: after },
    ).changed.some((name) => name.includes("old.py")),
  );
  assert.throws(
    () =>
      symbolTimeline(
        old,
        { repositoryId: 52, revision: base, graph: before },
        { repositoryId: 53, revision: merged, graph: after },
      ),
    /mis-scoped/,
  );
  const docs = [{ path: "README.md", source: "Runs .github/workflows/release.yml." }];
  assert.equal(workflowDrift(after, docs, "selected")[0]?.outcome, "unverified");
  assert.equal(workflowDrift(after, docs, "complete")[0]?.outcome, "missing");
});

test("three observed closed website pull requests replay against their exact merge commits", async () => {
  const { readFileSync } = await import("node:fs");
  const rows = JSON.parse(
    readFileSync(new URL("../fixtures/website-merged-observations.json", import.meta.url), "utf8"),
  ) as unknown[];
  const result = importHistory(729939093, [], [{ cursor: null, next: null, rows }]);
  assert.deepEqual(
    result.rows.map(({ number }) => number),
    [2, 3, 4],
  );
  assert.ok(
    result.rows.every(
      (row) => row.disposition === "merged" && row.merged !== null && row.parents.length === 2,
    ),
  );
  assert.equal(
    importHistory(729939093, result.rows, [{ cursor: null, next: null, rows }]).digest,
    result.digest,
  );
});

test("history lookup matches authorized issue and PR references without retrieving a foreign revision", async () => {
  const { historySearch } = await import("../src/history.ts");
  const local = { ...old, changes: [{ path: "src/brush.ts", before: blob, after: newBlob }] };
  const foreign = { ...local, repositoryId: 99, number: 123 };
  assert.deepEqual(
    historySearch([foreign, local], 52, "issue #12", () => false),
    [],
  );
  const [hit] = historySearch([foreign, local], 52, "issue #12", () => true);
  assert.ok(hit);
  assert.equal(hit.change.number, 4);
  assert.deepEqual(hit.issues, [12]);
  assert.equal(hit.change.revision, merged);
  assert.equal(historySearch([local], 52, "PR #4", () => true).length, 1);
  assert.equal(historySearch([local], 52, "brush", () => true).length, 1);
  assert.equal(historySearch([local], 52, "PR #123", () => true).length, 0);
});
