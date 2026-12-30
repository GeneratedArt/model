import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approveBrief,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { selectDirection } from "../../../research/art-direction/src/direction.ts";
import { ArtDialogue } from "../src/history.ts";

const digest = `sha256:${"a".repeat(64)}`;
const alternate = `sha256:${"b".repeat(64)}`;
function dialogue(text = "three blue forms, keep the centre fixed, six-second loop") {
  return new ArtDialogue(
    selectDirection(approveBrief(parseBrief(text, "en"), 1), "flow-lines"),
    123,
    [{ id: "outer", generated: digest, current: digest, controls: ["outerSpeed"] }],
  );
}
const values = (studio: ArtDialogue) => semanticControls(studio.snapshot.selection.approved.brief);
const apply = (studio: ArtDialogue, text: string) =>
  studio.accept(studio.propose(text, studio.view()));

test("requested revision locks the centre, slows only the outer layers and excludes red", () => {
  const studio = dialogue();
  const proposal = studio.propose(
    "keep the centre fixed, slow the outer layers and use no red",
    studio.view(),
  );
  assert.deepEqual(
    proposal.changed.map(({ field }) => field),
    ["excludedColours", "outerSpeed"],
  );
  assert.equal(values(studio).outerSpeed, undefined);
  studio.accept(proposal);
  assert.deepEqual(values(studio), {
    subjectCount: 3,
    palette: ["blue"],
    centreFixed: true,
    durationMs: 6000,
    loop: true,
    outerSpeed: 50,
    excludedColours: ["red"],
  });
});

test("undo and redo restore graph and seed", () => {
  const studio = dialogue();
  const original = studio.snapshot;
  apply(studio, "slow the outer layers");
  const revised = studio.snapshot;
  assert.equal(studio.undo(studio.view()), true);
  assert.deepEqual(studio.snapshot, original);
  assert.equal(studio.redo(studio.view()), true);
  assert.deepEqual(studio.snapshot, revised);
});

test("a stale preview and a repeated stale edit cannot apply", () => {
  const studio = dialogue();
  const old = studio.view();
  let stopped = 0;
  const render = studio.beginPreview(old, () => {
    stopped++;
  });
  apply(studio, "use no red");
  assert.equal(stopped, 1);
  assert.equal(studio.finishPreview(render, "old-frame"), false);
  assert.throws(() => studio.propose("slow the outer layers", old), /stale_view/u);
  assert.equal(studio.preview, null);
});

test("a branch switch invalidates visible alternative references", () => {
  const studio = dialogue();
  const visible = studio.view();
  studio.fork("variant", visible);
  assert.throws(() => studio.choose("second", visible), /stale_view/u);
  studio.choose("second", studio.view());
  assert.equal(studio.snapshot.selection.direction.structure.id, "point-field");
});

test("selective disjoint merges preserve the other branch controls", () => {
  const studio = dialogue();
  studio.fork("variant", studio.view());
  apply(studio, "use no red");
  apply(studio, "slow the outer layers");
  studio.selectBranch("main");
  assert.equal(studio.compare("variant").length, 2);
  assert.deepEqual(studio.merge("variant", ["excludedColours"], studio.view()), {
    status: "merged",
    changed: ["excludedColours"],
  });
  assert.equal(values(studio).outerSpeed, undefined);
  assert.deepEqual(studio.merge("variant", ["outerSpeed"], studio.view()), {
    status: "merged",
    changed: ["outerSpeed"],
  });
  assert.equal(values(studio).outerSpeed, 50);
});

test("overlapping edits produce a field conflict", () => {
  const studio = dialogue();
  studio.fork("variant", studio.view());
  apply(studio, "slow the outer layers");
  studio.selectBranch("main");
  apply(studio, "slow the outer layers");
  apply(studio, "slow the outer layers");
  assert.deepEqual(studio.merge("variant", ["outerSpeed"], studio.view()), {
    status: "conflict",
    conflicts: [{ field: "outerSpeed", reason: "overlap" }],
  });
});

test("manual code conflict keeps the author's region intact", () => {
  const studio = dialogue();
  studio.fork("variant", studio.view());
  apply(studio, "slow the outer layers");
  studio.selectBranch("main");
  studio.manualCode("outer", alternate, studio.view());
  assert.throws(
    () => studio.propose("slow the outer layers", studio.view()),
    /manual_code_conflict/u,
  );
  assert.deepEqual(studio.merge("variant", ["outerSpeed"], studio.view()), {
    status: "conflict",
    conflicts: [{ field: "outerSpeed", reason: "manual_code" }],
  });
  assert.equal(studio.snapshot.regions[0]?.current, alternate);
});

test("ambiguous pronouns, locked timing and quoted commands are refused", () => {
  const studio = dialogue("three blue forms, 4 seconds");
  for (const text of ["change that one", "run shell", '"slow the outer layers"']) {
    assert.throws(() => studio.propose(text, studio.view()), /ambiguous_edit/u);
  }
  assert.throws(
    () => studio.propose("make it twice as slow but still six seconds", studio.view()),
    /timing_needs_review/u,
  );
});

test("a new edit after undo clears the redo branch", () => {
  const studio = dialogue();
  apply(studio, "use no red");
  studio.undo(studio.view());
  apply(studio, "slow the outer layers");
  assert.equal(studio.redo(studio.view()), false);
  assert.equal(values(studio).excludedColours, undefined);
});

test("a modified proposal never becomes the accepted revision", () => {
  const studio = dialogue();
  const proposal = studio.propose("use no red", studio.view());
  assert.throws(() => studio.accept({ ...proposal, changed: [] }), /unreviewed_proposal/u);
  assert.equal(values(studio).excludedColours, undefined);
});
