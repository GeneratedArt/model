import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the corpus builds and runs original programs and preserves partition and export boundaries", () => {
  const result = spawnSync("python3", ["-B", "research/creative-corpus/test/test_corpus.py"], {
    cwd: new URL("../../..", import.meta.url),
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("the paired program retains shared provenance and cohort identities and rejects another artwork", async () => {
  const { readFileSync } = await import("node:fs");
  const { validateRecord } = await import("../../../packages/contracts/src/index.ts");
  const { bindProgramEvidence, frozenCohortIdentity } = await import("../src/evidence.ts");
  const program = {
    id: "original-line-study",
    revision: "r1",
    lineage: "original-line-family",
    language: "python3" as const,
    program: 'print("synthetic original line")\n',
    at: "2026-03-01T00:00:00.000Z",
  };
  const bound = bindProgramEvidence(program);
  assert.deepEqual(validateRecord(bound.source), bound.source);
  assert.equal(bound.source.provenance.evidenceClass, "synthetic");
  assert.notEqual(frozenCohortIdentity([{ ...bound.evaluationCase }]), frozenCohortIdentity([]));
  const other = readFileSync(
    new URL("../../../packages/artwork-manifest/fixtures/valid/variable.json", import.meta.url),
    "utf8",
  );
  assert.throws(() => bindProgramEvidence(program, other), /corpus_manifest_mismatch/);
});
