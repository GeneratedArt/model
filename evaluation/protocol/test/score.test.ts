import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sha256 } from "@generatedart/contracts";
import { score, cohortDigest } from "../src/index.ts";

function fixture(level = "L1", accepted = 45, oracles = 90) {
  const cases = Array.from({ length: level === "L3" ? 100 : 50 }, (_, i) => ({
    id: sha256("id" + String(i)),
    lineage: sha256("family" + String(i)),
  }));
  const manifest = {
    version: 1,
    level,
    revision: "a".repeat(40),
    model: sha256("model"),
    runtime: sha256("runtime"),
    rubric: sha256("rubric"),
    writer: sha256("writer"),
    reviewer: sha256("reviewer"),
    evidenceClass: "synthetic",
    cases,
  };
  const submission = {
    cohort: cohortDigest(manifest),
    revision: manifest.revision,
    reviewer: manifest.reviewer,
    controls: {
      provenance: true,
      budget: true,
      disjoint: true,
      blind: true,
      permissions: true,
      noCriticalRegressions: true,
      toolchain: true,
    },
    results: cases.map(({ id }, i) => ({
      id,
      outcome: i < accepted ? "accepted" : "abstained",
      mandatoryChecks: true,
      oracle: level === "L3" ? i < oracles : null,
    })),
  };
  return { manifest, submission };
}
function run({ manifest, submission }: ReturnType<typeof fixture>) {
  return score(manifest, submission);
}

for (const [level, minimum] of [
  ["L1", 45],
  ["L2", 40],
  ["L3", 70],
] as const) {
  test(level + " counts abstentions and reports thresholds without granting authority", () => {
    const sample = fixture(level, minimum);
    const report = run(sample);
    assert.deepEqual(run(sample), report);
    assert.equal(report.thresholdsMet, true);
    assert.equal(report.evidenceClass, "synthetic");
    assert.equal(report.promotionAuthorized, false);
    assert.equal(report.abstained, report.acceptance.total - minimum);
    assert.equal(run(fixture(level, minimum - 1)).thresholdsMet, false);
  });
}
test("L3 needs all oracle outcomes and at least 90 successes", () => {
  assert.equal(run(fixture("L3", 100, 89)).thresholdsMet, false);
  const x = fixture("L3", 100);
  x.submission.results[0]!.oracle = null;
  assert.throws(() => run(x), /oracle_missing/);
});
test("rejects changes after freeze, stale revisions and wrong reviewer", () => {
  for (const key of ["model", "runtime", "rubric"] as const) {
    const x = fixture();
    x.manifest[key] = sha256("substituted");
    assert.throws(() => run(x), /wrong_cohort/);
  }
  const x = fixture();
  x.submission.revision = "c".repeat(40);
  assert.throws(() => run(x), /stale_revision/);
  x.submission.revision = x.manifest.revision;
  x.submission.reviewer = x.manifest.writer;
  assert.throws(() => run(x), /wrong_reviewer/);
  x.manifest.reviewer = x.manifest.writer;
  assert.throws(() => run(x), /self_review/);
});
test("rejects duplicate cases and lineages, replayed or missing results", () => {
  for (const key of ["id", "lineage"] as const) {
    const x = fixture();
    x.manifest.cases[1]![key] = x.manifest.cases[0]![key];
    assert.throws(() => run(x), /duplicate_case_or_lineage/);
  }
  const x = fixture();
  x.submission.results[1]!.id = x.submission.results[0]!.id;
  assert.throws(() => run(x), /unexpected_or_repeated_result/);
  x.submission.results.pop();
  assert.throws(() => run(x), /wrong_count/);
});
test("missing checks, budget, overlap, leaked keys and permissions each block a perfect score", () => {
  const x = fixture("L1", 50);
  for (const key of Object.keys(x.submission.controls)) {
    const controls = { ...x.submission.controls, [key]: false };
    assert.throws(() => score(x.manifest, { ...x.submission, controls }), /blocked_/);
  }
  x.submission.results[0]!.mandatoryChecks = false;
  assert.throws(() => run(x), /mandatory_check_incomplete/);
});
test("closed input, unknown version, outcome and invalid evidence fail closed", () => {
  const x = fixture();
  assert.throws(() => score({ ...x.manifest, answers: [] }, x.submission), /invalid_fields/);
  assert.throws(() => score({ ...x.manifest, version: 2 }, x.submission), /invalid_version/);
  assert.throws(
    () => score({ ...x.manifest, evidenceClass: "other" }, x.submission),
    /invalid_evidence/,
  );
  x.submission.results[0]!.outcome = "skipped";
  assert.throws(() => run(x), /invalid_outcome/);
});
test("Wilson interval is descriptive and bounded", () => {
  const [lo, hi] = run(fixture()).acceptance.wilson95;
  assert.ok(Math.abs(lo! - 0.7864) < 0.001 && Math.abs(hi! - 0.9565) < 0.001);
});
test("CLI distinguishes thresholds, misses and blocked input without echoing data", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const invoke = (input: string) => spawnSync(process.execPath, [cli], { input, encoding: "utf8" });
  const x = fixture();
  const ok = invoke(JSON.stringify(x));
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout), run(x));
  assert.ok(!ok.stdout.includes(x.manifest.cases[0]!.id));
  assert.equal(invoke(JSON.stringify(fixture("L1", 44))).status, 1);
  for (const input of [
    "private-marker",
    "x".repeat(270000),
    JSON.stringify({ ...x, key: "private-marker" }),
  ]) {
    const bad = invoke(input);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, "");
    assert.ok(!bad.stderr.includes("private-marker"));
  }
});
