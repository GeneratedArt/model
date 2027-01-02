import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  createReviewPacket,
  reviewIsCurrent,
  type Observation,
  type ReviewInputs,
} from "../src/index.ts";

const current = {
  base: "a".repeat(40),
  head: "b".repeat(40),
  oracle: sha256("oracle"),
  environment: sha256("runtime"),
  policy: sha256("policy"),
};
const baseTree = sha256("base"),
  headTree = sha256("head");
const observed = (tree: string, verdict: "fail" | "pass"): Observation => ({
  tree,
  oracle: current.oracle,
  environment: current.environment,
  checks: [
    { id: "regression", verdict, artifact: sha256(verdict) },
    { id: "old-client", verdict: "pass", artifact: sha256("unchanged") },
  ],
});
const inputs: ReviewInputs = {
  current,
  evidenceClass: "observed",
  regression: "regression",
  requirements: ["regression", "old-client"],
  scope: ["worker/fixture.ts"],
  subject: {
    ...current,
    repository: "GeneratedArt/model",
    baseTree,
    headTree,
    patch: sha256("patch"),
    author: "writer",
    paths: ["worker/fixture.ts"],
  },
  runs: {
    base: observed(baseTree, "fail"),
    candidate: observed(headTree, "pass"),
    rollback: observed(baseTree, "fail"),
  },
};

test("review binds current packet and independent human", () => {
  const packet = createReviewPacket(inputs);
  assert.equal(packet.state, "ready");
  const decision = {
    reviewer: "reader",
    packetDigest: packet.digest,
    verdict: "approve" as const,
    expiresAt: 20,
  };
  assert.equal(reviewIsCurrent(packet, decision, packet.digest, 19), true);
  assert.equal(reviewIsCurrent(packet, decision, packet.digest, 20), false);
  assert.equal(
    reviewIsCurrent(packet, { ...decision, reviewer: "writer" }, packet.digest, 19),
    false,
  );
  assert.equal(
    reviewIsCurrent(packet, { ...decision, packetDigest: sha256("claimed") }, packet.digest, 19),
    false,
  );
  assert.equal(
    reviewIsCurrent(
      { ...packet, subject: { ...packet.subject, head: "c".repeat(40) } },
      decision,
      packet.digest,
      19,
    ),
    false,
  );
  const synthetic = createReviewPacket({ ...inputs, evidenceClass: "synthetic" });
  assert.equal(
    reviewIsCurrent(
      synthetic,
      { ...decision, packetDigest: synthetic.digest },
      synthetic.digest,
      19,
    ),
    false,
  );
});

test("refuses false green, deleted checks, edited oracle, skipped browser and stale candidate", () => {
  const { base, candidate, rollback } = inputs.runs;
  for (const altered of [
    { ...inputs, runs: { base: observed(baseTree, "pass"), candidate, rollback } },
    {
      ...inputs,
      runs: { base, candidate: { ...candidate, checks: candidate.checks.slice(0, 1) }, rollback },
    },
    {
      ...inputs,
      runs: { base, candidate: { ...candidate, oracle: sha256("writer oracle") }, rollback },
    },
    {
      ...inputs,
      runs: {
        base,
        candidate: {
          ...candidate,
          checks: candidate.checks.map((check) => ({ ...check, verdict: "skipped" as const })),
        },
        rollback,
      },
    },
    { ...inputs, current: { ...current, head: "c".repeat(40) } },
    { ...inputs, checkout: { baseTree, headTree, patch: sha256("substituted patch") } },
    {
      ...inputs,
      checkout: { baseTree, headTree: sha256("unreviewed tree"), patch: inputs.subject.patch },
    },
    { ...inputs, scope: [] },
  ])
    assert.equal(createReviewPacket(altered).state, "blocked");
});
