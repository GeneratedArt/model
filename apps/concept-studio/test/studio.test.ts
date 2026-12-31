import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import {
  compare,
  draft,
  FOLD_BRIEF,
  plan,
  render,
  RetainedSelection,
  revise,
  sensorStudy,
  SENSOR_BRIEF,
  start,
  verify,
} from "../src/index.ts";
import { evidenceDigest } from "../../../evaluation/protocol/src/evidence.ts";
import { inspectLoop } from "../src/video.ts";

test("offline fixture compiles sketch, reopens layered vector and scene, and decodes 72 moving frames", () => {
  const brief = draft(FOLD_BRIEF);
  const session = start(brief, "folded-forms", 14);
  assert.equal(plan(session).status, "planned");
  const original = render(session);
  assert.equal(original.status, "rendered");
  assert.ok(verify(original));
  assert.equal(inspectLoop(original.video)?.frames, 72);
  assert.equal(inspectLoop(original.video)?.durationMs, 6000);
  assert.match(original.still, /<circle /);
  assert.ok(original.source["program.mjs"]);
  assert.equal(JSON.stringify(original.receipt).includes(FOLD_BRIEF), false);

  session.fork("slower", session.view());
  session.selectBranch("slower");
  assert.deepEqual(revise(session, "only slow the unfolding"), ["outerSpeed"]);
  const updated = render(session);
  assert.equal(updated.status, "rendered");
  assert.ok(verify(updated));
  assert.equal(updated.receipt.scene, original.receipt.scene);
  assert.deepEqual(updated.program.palette, original.program.palette);
  assert.notEqual(updated.receipt.video, original.receipt.video);
  assert.equal(session.undo(session.view()), true);
  assert.deepEqual(render(session), original);

  const selected = new RetainedSelection();
  assert.equal(selected.choose(original, sha256("wrong receipt")), false);
  assert.equal(selected.choose(original, original.receipt.digest), true);
  selected.forget();
  assert.equal(selected.selection, null);
  const substitute = { ...original, video: Buffer.from(original.still) };
  const { digest: originalDigest, ...record } = original.receipt;
  assert.equal(originalDigest, evidenceDigest(record));
  for (const [part, changed] of [
    ["still", original.still.replace("<circle ", "<ellipse ")],
    ["scene", "{}"],
  ] as const) {
    const relabeled = { ...record, [part]: sha256(changed) };
    assert.equal(
      verify({
        ...original,
        [part]: changed,
        receipt: { ...relabeled, digest: evidenceDigest(relabeled) },
      }),
      false,
    );
  }
  const source = { ...original.source, "program.mjs": "export default {};" };
  const relabeled = { ...record, source: evidenceDigest(source) };
  assert.equal(
    verify({ ...original, source, receipt: { ...relabeled, digest: evidenceDigest(relabeled) } }),
    false,
  );
  const claimed = {
    ...record,
    evidenceClass: "observed",
    browser: "qualified",
    speech: "qualified",
    sceneExecution: "rendered",
  };
  const altered = {
    ...claimed,
    digest: evidenceDigest(claimed),
  } as unknown as typeof original.receipt;
  assert.equal(verify({ ...original, receipt: altered }), false);
  assert.equal(verify(substitute), false);
});

test("manual conflict, missing browser and typed fallback are legible", () => {
  const session = start(draft(FOLD_BRIEF), "folded-forms", 2);
  session.manualCode("motion-region", sha256("hand-edited"), session.view());
  assert.throws(() => revise(session, "only slow the unfolding"), /manual_code_conflict/);
  const assessment = plan(session);
  assert.equal(assessment.status, "planned");
  assert.equal(assessment.browser, "missing");
  const invalid = start(draft("three blue forms"), "point-field", 2);
  assert.equal(plan(invalid).status, "refused");
  const sensor = sensorStudy();
  assert.equal(sensor.verified, true);
  const second = draft(SENSOR_BRIEF);
  assert.ok(compare(second).directions.length >= 2);
  assert.notEqual(
    compare(second).directions[0]?.structure.id,
    compare(second).directions[1]?.structure.id,
  );
});
