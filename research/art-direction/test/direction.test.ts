import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveBrief,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { alternatives, requireSelection, selectDirection } from "../src/direction.ts";

for (const prompt of [
  "quiet storm",
  "the silence after a storm",
  "surprise me",
  "tormenta tranquila",
  "tempête calme",
  "three blue forms",
  "no flashing",
  "keep the centre fixed",
  "folded paper",
  "3d scene",
  "left of the centre",
  "no red",
]) {
  test(prompt, () => {
    const brief = approveBrief(parseBrief(prompt, "en"), 1);
    const choices = alternatives(brief);
    if (prompt === "folded paper") {
      assert.equal(choices.directions.length, 1);
      assert.equal(choices.limit, "locked_geometry_limits_structures");
      return;
    }
    assert.equal(choices.directions.length, 3);
    for (const field of ["algorithm", "hierarchy", "motionLaw", "control"] as const) {
      assert.equal(new Set(choices.directions.map(({ structure }) => structure[field])).size, 3);
    }
    for (const { structure } of choices.directions) {
      const selected = selectDirection(brief, structure.id);
      assert.deepEqual(semanticControls(selected.approved.brief), semanticControls(brief.brief));
      assert.equal(requireSelection(selected).digest, selected.digest);
    }
  });
}

test("can borrow a hierarchy but leaves a locked composition alone", () => {
  const brief = approveBrief(parseBrief("quiet storm, three blue forms", "en"), 1);
  const borrow = selectDirection(brief, "flow-lines", "point-field");
  assert.equal(requireSelection(borrow).direction.structure.hierarchy, "scattered_clusters");
  assert.equal(borrow.direction.structure.algorithm, "streamline");
  const locked = approveBrief(parseBrief("left of the centre", "en"), 1);
  assert.throws(() => selectDirection(locked, "flow-lines", "point-field"), /composition_locked/u);
});

test("metaphor explanations are distinct without changing explicit palette or motion locks", () => {
  const quiet = approveBrief(parseBrief("quiet storm; tres pájaros; use blue; calm", "es"), 1);
  const after = approveBrief(
    parseBrief("the silence after a storm; tres pájaros; use blue; calm", "en"),
    1,
  );
  const early = alternatives(quiet).directions;
  const late = alternatives(after).directions;
  assert.equal(early.length, 3);
  assert.equal(new Set(early.map((choice) => choice.structure.concept)).size, 3);
  assert.notDeepEqual(
    early.map(({ structure }) => structure.concept),
    late.map(({ structure }) => structure.concept),
  );
  for (const choice of early) {
    assert.equal(choice.colourRelation, "shared_palette");
    assert.ok(choice.rationale.some(({ field, span }) => field === "intention" && span !== null));
    assert.ok(!choice.proposals.includes("tonal_relation"));
  }
  const motion = alternatives(approveBrief(parseBrief("quiet storm; slowly unfold", "en"), 1));
  assert.equal(motion.directions.length, 3);
  assert.ok(motion.directions.every(({ structure }) => structure.motionLaw === "hinged_easing"));
  const still = alternatives(approveBrief(parseBrief("quiet storm; still", "en"), 1));
  assert.ok(still.directions.every((choice) => choice.structure.motionLaw === "stationary"));
});
