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
