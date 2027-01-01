import assert from "node:assert/strict";
import { test } from "node:test";
import { STUDIES, studyProgram } from "../../../labs/creative-coding/src/studies.ts";
import { applyEdit } from "../../visual-program/src/edit.ts";
import { programDigest } from "../../visual-program/src/program.ts";
import { refineSpace } from "../src/refine.ts";

for (const study of STUDIES) {
  test(`bounded refinement against zero edit and equal-budget random for ${study.id}`, () => {
    const original = studyProgram(study);
    const program = {
      ...original,
      controls: original.controls.map((knob, i) => (i === 0 ? { ...knob, locked: true } : knob)),
    };
    const digest = programDigest(program);
    const result = refineSpace(program, {
      base: digest,
      frame: 15,
      region: { left: 0, right: 48, top: 0, bottom: 96 },
      lockedRegion: { left: 92, right: 96, top: 92, bottom: 96 },
      minimumGainPixels: 1,
      outsideTolerancePixels: 1000,
      candidateLimit: 6,
    });
    assert.equal(result.baseline.zeroEditGainPixels, 0);
    assert.equal(result.baseline.randomAttempts, result.attempted);
    assert.ok(result.variants.length <= 4 && result.attempted <= 6);
    for (const { program: candidate, inverse, edit, measured } of result.variants) {
      assert.deepEqual(candidate.controls[0], program.controls[0]);
      assert.equal(edit.base, digest);
      assert.equal(measured.locked, 0);
      assert.ok(measured.gain >= 1 && measured.changedOutside <= 1000);
      assert.equal(applyEdit(candidate, inverse).digest, digest);
    }
  });
}

test("reports a feasible localized change and refuses contradictory constraints", () => {
  const program = studyProgram(STUDIES.find(({ id }) => id === "seeded-islands")!);
  const base = programDigest(program);
  const region = { left: 0, right: 96, top: 0, bottom: 96 };
  const options = {
    base,
    frame: 0,
    region,
    minimumGainPixels: 1,
    outsideTolerancePixels: 0,
    candidateLimit: 6,
  };
  const feasible = refineSpace(program, { ...options, lockedRegion: null });
  assert.equal(feasible.stop, "completed");
  assert.ok(
    Math.max(...feasible.variants.map(({ measured }) => measured.gain)) >=
      feasible.baseline.randomBestGainPixels,
  );
  const impossible = refineSpace(program, { ...options, lockedRegion: region });
  assert.equal(impossible.stop, "no_feasible_edit");
  assert.throws(
    () => refineSpace(program, { ...options, base: "old", lockedRegion: null }),
    /stale_edit/u,
  );
  const acrossTime = refineSpace(program, { ...options, lockedRegion: null, checkpoints: [1, 15] });
  assert.ok(acrossTime.variants.length);
  for (const { coverage } of acrossTime.variants) {
    assert.deepEqual(
      coverage.map(({ frame }) => frame),
      [0, 1, 15],
    );
    assert.ok(
      coverage.every(
        ({ gain, locked, changedOutside }) => gain >= 1 && locked === 0 && changedOutside === 0,
      ),
    );
  }
  assert.throws(
    () => refineSpace(program, { ...options, lockedRegion: null, checkpoints: [0] }),
    /invalid_edit_request/u,
  );
  assert.throws(
    () => refineSpace(program, { ...options, lockedRegion: null }, { deadlineMs: 1, now: () => 1 }),
    /edit_deadline/u,
  );
});
