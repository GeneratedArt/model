import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { readSimilarityEvidence } from "../src/evidence.ts";

test("the public evidence shape contains safe references and review reasons only", () => {
  const match = { reference: "original-pair", revision: "r1", reasons: ["near-perceptual"] };
  const receipt = {
    method: "synthetic-structure-pixels/1",
    status: "review-required",
    matches: [match],
  };
  assert.deepEqual(readSimilarityEvidence(receipt), receipt);
  for (const value of [
    { ...receipt, status: "infringement" },
    { ...receipt, matches: [{ ...match, thumbnail: "unapproved" }] },
    { ...receipt, matches: [{ ...match, reference: "https://private.example/reference" }] },
    { ...receipt, matches: [match, match] },
  ])
    assert.throws(() => readSimilarityEvidence(value), /similarity/);
});

test("original similarity comparison covers image changes, code structure and withdrawn references", () => {
  const result = spawnSync("python3", ["-B", "evaluation/art-similarity/test/test_similarity.py"], {
    cwd: new URL("../../..", import.meta.url),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
