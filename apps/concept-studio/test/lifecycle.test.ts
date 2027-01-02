import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { compareStages } from "../../../packages/art-output-plans/src/workflow.ts";
import { rasterDigest } from "../../../packages/artwork-manifest/src/digests.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { VoiceInput } from "../../voice-input/src/voice.ts";
import {
  draft,
  draftFromVoice,
  FIXTURE_RIGHTS,
  FOLD_BRIEF,
  SENSOR_BRIEF,
  reconcileStudioCode,
  render,
  RetainedSelection,
  revise,
  start,
} from "../src/index.ts";
import {
  evidencePackage,
  previewPlan,
  proposeReferenceEdit,
  renderApproved,
} from "../src/lifecycle.ts";
import { mappedSensorStudy } from "../src/sensor.ts";

const studio = () => start(draft(FOLD_BRIEF), "folded-forms", 14);
const signal = () => new AbortController().signal;
const allowed = (workflow: { readonly rightsDigest: string }) =>
  workflow.rightsDigest === FIXTURE_RIGHTS;

test("reviewed synthetic input requires correction and approval before any dispatch", async () => {
  let disposed = false;
  const voice = new VoiceInput({
    now: () => 0,
    after: () => () => {},
    capture: async () => assert.fail("device access"),
    transcribe: async () => ({
      segments: [
        {
          id: "brief",
          startMs: 0,
          endMs: 250,
          language: "en",
          text: FOLD_BRIEF.replace("no red", "red"),
          ambiguity: "exclusion",
          alternatives: [FOLD_BRIEF],
        },
      ],
      nonSpeech: [],
      evidenceClass: "synthetic",
      modelVersion: "fixture-v1",
      runtimeVersion: "fixture-v1",
    }),
  });
  await voice.useLocalClip(
    {
      handle: "fixture",
      format: "pcm16",
      channels: 1,
      durationMs: 250,
      bytes: 8000,
      dispose: () => {
        disposed = true;
      },
    },
    { purpose: "artist_brief", transcribe: true, expiresAtMs: 100 },
  );
  const transcript = voice.draft();
  assert.ok(transcript);
  assert.equal(disposed, true);
  assert.throws(() => draftFromVoice(voice, transcript.revision), /transcript_needs_review/u);
  voice.correct(transcript.revision, "brief", FOLD_BRIEF);
  const corrected = voice.draft();
  assert.ok(corrected);
  const session = start(draftFromVoice(voice, corrected.revision), "folded-forms", 14);
  const { view, settings } = previewPlan(session);
  assert.equal(settings.status, "planned");
  assert.equal(settings.workflow.plans.length, 5);
  await assert.rejects(
    renderApproved(
      session,
      view,
      settings.workflow.digest,
      () => false,
      signal(),
      async () => assert.fail("render without rights"),
    ),
    /dispatch_denied/u,
  );
  const result = await renderApproved(session, view, settings.workflow.digest, allowed, signal());
  assert.equal(session.preview, result.receipt.digest);
  const retained = new RetainedSelection();
  assert.throws(() => evidencePackage(result, retained), /unapproved_evidence/u);
  assert.equal(retained.choose(result, result.receipt.digest), true);
  const packet = evidencePackage(result, retained);
  assert.equal(JSON.stringify(packet.record).includes(FOLD_BRIEF), false);
  for (const { name, sha256: expected } of packet.record.files) {
    const asset = packet.artifacts[name];
    assert.ok(asset);
    assert.equal(sha256(asset), expected);
  }
  assert.equal(voice.draft(), null);
});

test("superseded render is cancelled and current hand edits require reconciliation", async () => {
  const session = studio();
  const { view, settings } = previewPlan(session);
  assert.equal(settings.status, "planned");
  const waiting = Promise.withResolvers<undefined>();
  const pending = renderApproved(
    session,
    view,
    settings.workflow.digest,
    allowed,
    signal(),
    async (dialogue, active) => {
      await waiting.promise;
      active.throwIfAborted();
      return render(dialogue);
    },
  );
  session.fork("alternate", session.view());
  waiting.resolve(undefined);
  await assert.rejects(pending, /preview_superseded/u);
  assert.equal(session.preview, null);
  await assert.rejects(
    renderApproved(session, view, settings.workflow.digest, allowed, signal()),
    /stale_view/u,
  );
  session.manualCode("motion-region", sha256("artist edit"), session.view());
  await assert.rejects(
    renderApproved(session, session.view(), settings.workflow.digest, allowed, signal()),
    /manual_source_requires_reconciliation/u,
  );
});

test("scoped reference feedback preserves the centre, supports inverse and exposes code overlaps", () => {
  const session = studio();
  const before = render(session);
  assert.equal(before.status, "rendered");
  session.fork("slower", session.view());
  assert.deepEqual(revise(session, "only slow the unfolding"), ["outerSpeed"]);
  const after = render(session);
  assert.equal(after.status, "rendered");
  const stages = compareStages(before.settings.workflow, after.settings.workflow);
  assert.ok(stages.retained.length && stages.invalidated.length && stages.scheduled.length);
  const nextScene = after.settings.workflow.plans.find(({ medium }) => medium === "scene3d");
  assert.ok(nextScene?.jobs.every(({ id }) => stages.retained.includes(id)));
  assert.equal(session.undo(session.view()), true);
  const referenceFrame = rasterReference(after.program, 18);
  const reference = {
    purpose: "local_composition_feedback",
    rightsDigest: FIXTURE_RIGHTS,
    rasterDigest: rasterDigest(80, 80, referenceFrame.rgba),
    rgba: referenceFrame.rgba,
  } as const;
  const baseline = rasterReference(before.program, 18).rgba;
  const pixel = baseline.findIndex(
    (value, i) => i % 4 === 0 && value !== 13 && reference.rgba[i] === 13,
  );
  assert.ok(pixel >= 0);
  const x = (pixel / 4) % 80;
  const y = Math.floor(pixel / 4 / 80);
  const scope = {
    region: { left: x, right: x + 1, top: y, bottom: y + 1 },
    lockedRegion: { left: 38, right: 43, top: 38, bottom: 43 },
    outsideTolerancePixels: 1000,
  };
  assert.throws(
    () => proposeReferenceEdit(session, session.view(), before, reference, scope, () => false),
    /reference_rights_denied/u,
  );
  assert.throws(
    () =>
      proposeReferenceEdit(
        session,
        session.view(),
        before,
        { ...reference, rasterDigest: sha256("wrong image") },
        scope,
        () => true,
      ),
    /reference_digest_mismatch/u,
  );
  let checks = 0;
  assert.throws(
    () =>
      proposeReferenceEdit(session, session.view(), before, reference, scope, () => ++checks === 1),
    /reference_rights_ended/u,
  );
  assert.equal(checks, 2);
  const feedback = proposeReferenceEdit(
    session,
    session.view(),
    before,
    reference,
    scope,
    () => true,
  );
  assert.equal(feedback.status, "review");
  assert.equal(feedback.measurement.gain, 1);
  assert.equal(feedback.measurement.locked, 0);
  assert.deepEqual(
    applyEdit(applyEdit(before.program, feedback.edit).program, feedback.inverse).program,
    before.program,
  );
  session.accept(feedback.proposal);
  assert.deepEqual(render(session), after);
  const source = before.source["program.mjs"];
  assert.ok(source);
  const safe = reconcileStudioCode(
    before,
    { "program.mjs": source.replace("// Editable", "// Artist-edited") },
    after,
  );
  assert.equal(safe.status, "merged");
  assert.match(safe.files["program.mjs"] ?? "", /^\/\/ Artist-edited/u);
  assert.match(safe.files["program.mjs"] ?? "", /"value":1,/u);
  assert.deepEqual(
    reconcileStudioCode(
      before,
      { "program.mjs": source.replace('"value":2,', '"value":1.5,') },
      after,
    ),
    { status: "conflict", conflicts: ["program.mjs"] },
  );
});

test("the optional Python adapter maps only the built-in synthetic wave", (context) => {
  const study = mappedSensorStudy();
  if (study.status === "blocked" && study.reason === "mapping_runtime_unavailable") {
    assert.equal(study.verified, false);
    context.skip(study.reason);
    return;
  }
  assert.equal(study.status, "rendered");
  assert.equal(study.verified, true);
  assert.equal(study.seed, 19000);
});

test("comparison selects a different algorithm while retaining explicit locks", () => {
  const session = start(draft(SENSOR_BRIEF), "folded-forms", 14);
  const baseline = render(session);
  assert.equal(baseline.status, "rendered");
  session.fork("alternate", session.view());
  session.choose("second", session.view());
  const alternate = render(session);
  assert.equal(alternate.status, "rendered");
  assert.notEqual(baseline.program.nodes[0]?.op, alternate.program.nodes[0]?.op);
  assert.notEqual(baseline.receipt.video, alternate.receipt.video);
  assert.deepEqual(baseline.settings.workflow.subjectIds, alternate.settings.workflow.subjectIds);
  assert.deepEqual(baseline.program.palette, alternate.program.palette);
  assert.deepEqual(baseline.settings.camera, alternate.settings.camera);
  session.undo(session.view());
  assert.deepEqual(render(session), baseline);
});
