import assert from "node:assert/strict";
import { test } from "node:test";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { programDigest } from "../../../packages/visual-program/src/program.ts";
import { type ProgramIntent, repairFrozenMotion, synthesize } from "../src/synthesis.ts";
import { reviewProgram, reviewRevision } from "../src/review.ts";

const digest = `sha256:${"a".repeat(64)}`;
const intent = {
  version: 1,
  briefDigest: digest,
  width: 72,
  height: 72,
  frames: 30,
  seed: 5,
  target: "canvas",
  palette: ["#79e5ca", "#ffc889"],
  arrangement: "constellation",
  motion: true,
  fixedFocus: true,
  density: 12,
  lockedDensity: true,
} as const satisfies ProgramIntent;

for (const [index, arrangement] of (
  ["current", "constellation", "contours", "folds"] as const
).entries()) {
  for (const motion of [true, false]) {
    test(`${arrangement}, ${motion ? "motion" : "still"}`, () => {
      const request = {
        ...intent,
        seed: index + 10,
        motion,
        arrangement,
        target: motion ? "canvas" : "svg",
      } as const;
      const result = synthesize(request);
      assert.equal(result.retrieval.length, 0);
      assert.equal(result.baseline, null);
      assert.ok(result.candidates.length >= 2);
      assert.ok(new Set(result.candidates.map(({ structure }) => structure.family)).size >= 2);
      for (const candidate of result.candidates) {
        assert.equal(candidate.metrics.moving, motion);
        assert.deepEqual(candidate.program.palette, request.palette);
        assert.deepEqual(
          candidate.program.controls.find(({ name }) => name === "density")?.locked,
          true,
        );
        assert.equal(rasterReference(candidate.program, 0).marks.at(-1)?.x, request.width / 2);
      }
    });
  }
}

test("repairs frozen outer motion once while the pinned focal mark stays fixed", () => {
  const still = synthesize({ ...intent, motion: false }).candidates[0]!;
  const repaired = repairFrozenMotion(intent, still);
  assert.equal(repaired.status, "repaired");
  assert.equal(repaired.original.moving, false);
  assert.equal(repaired.metrics.moving, true);
  assert.equal(programDigest(repaired.rollback), still.digest);
  assert.deepEqual(
    rasterReference(repaired.repaired, 0).marks.at(-1),
    rasterReference(repaired.repaired, 10).marks.at(-1),
  );
});

test("optional proposals are gated and cannot change artist constraints", () => {
  const denied = synthesize(intent, { authorize: () => false, propose: () => assert.fail() });
  assert.equal(denied.proposal, "refused");
  const invalid = synthesize(intent, {
    authorize: () => true,
    propose: () => ({ family: "folds", finish: "warp", seed: 2 }),
  });
  assert.equal(invalid.proposal, "refused");
  const valid = synthesize(intent, {
    authorize: () => true,
    propose: () => ({ family: "folds", finish: "warp" }),
  });
  assert.equal(valid.proposal, "validated");
  assert.equal(valid.injectedCandidate?.program.seed, intent.seed);
  const selected = valid.candidates[0]!;
  assert.throws(
    () =>
      applyEdit(selected.program, {
        base: selected.digest,
        changes: [{ control: "density", from: 12, to: 16 }],
      }),
    /artist_control_locked/u,
  );
  assert.throws(() => synthesize({ ...intent, target: "svg" }), /motion_target_incompatible/u);
});

test("public frame review rejects a forged moving score and checks the repair with fresh evidence", () => {
  const still = synthesize({ ...intent, motion: false }).candidates[0]!;
  const claimed = { ...still, metrics: { ...still.metrics, moving: true } };
  const readback = reviewProgram(intent, claimed.program);
  assert.equal(readback.status, "observed");
  assert.deepEqual(readback.evidence.problems, ["frozen_motion"]);
  const revised = reviewRevision(intent, claimed);
  assert.equal(revised.status, "refined");
  assert.equal(revised.after.evidence.frames.length, 3);
  assert.deepEqual(revised.after.evidence.problems, []);
  assert.equal(revised.after.artistReview, "pending");
  assert.equal(programDigest(revised.rollback), still.digest);
  assert.equal(
    reviewRevision(intent, { ...claimed, program: revised.program }).status,
    "unchanged",
  );
  assert.deepEqual(reviewProgram(intent, { ...claimed.program, seed: intent.seed + 1 }), {
    status: "refused",
    reason: "artist_constraints_differ",
  });
});
