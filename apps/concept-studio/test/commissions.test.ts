import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import {
  openCommission,
  previewCommission,
  renderCommission,
  reviewConcept,
} from "../src/commissions.ts";
import { RetainedSelection, render, revise, verify } from "../src/index.ts";
import { evidencePackage, previewPlan, renderApproved } from "../src/lifecycle.ts";
import { diagnoseBundle } from "../src/diagnostics.ts";

const signal = () => new AbortController().signal;
const planDigest = (studio: Extract<ReturnType<typeof openCommission>, { status: "opened" }>) => {
  const { settings } = studio.plan;
  assert.equal(settings.status, "planned");
  return settings.workflow.digest;
};

test("a typed metaphor yields a redacted intent and materially different supervised outputs", async () => {
  const card = previewCommission("after-storm");
  assert.equal(card.question, null);
  assert.equal(card.intent.controls.affect.intention, "after_storm");
  assert.equal(card.alternatives.directions.length, 3);
  assert.ok(
    card.alternatives.directions.every(({ rationale }) =>
      rationale.some(({ field, span }) => field === "intention" && span !== null),
    ),
  );
  assert.match(reviewConcept("unlimited live inputs").question ?? "", /unresolved phrase/u);
  const spanish = reviewConcept("dos formas verdes; campo de puntos", "es");
  const french = reviewConcept("deux formes vertes; champ de points", "fr");
  assert.deepEqual(spanish.intent.controls.subject, french.intent.controls.subject);
  assert.deepEqual(spanish.intent.controls.appearance, french.intent.controls.appearance);
  assert.notEqual(spanish.intent.sourceDigest, french.intent.sourceDigest);
  const flow = openCommission("after-storm", "flow-lines");
  const points = openCommission("after-storm", "point-field");
  assert.equal(flow.status, "opened");
  assert.equal(points.status, "opened");
  await assert.rejects(
    renderCommission(flow, sha256("stale"), signal()),
    /stale_workflow_approval/u,
  );
  const a = await renderCommission(flow, planDigest(flow), signal());
  const b = await renderCommission(points, planDigest(points), signal());
  assert.equal(a.bundle.settings.count, 2);
  assert.deepEqual(a.bundle.program.palette, b.bundle.program.palette);
  assert.equal(a.bundle.program.nodes[0]?.op, "flow");
  assert.equal(b.bundle.program.nodes[0]?.op, "scatter");
  assert.notEqual(a.bundle.receipt.mesh, b.bundle.receipt.mesh);
  assert.notEqual(a.bundle.receipt.video, b.bundle.receipt.video);
  assert.equal(a.diagnostics.still.centreInk, 0);
  assert.equal(a.diagnostics.animation.frames, 72);
  assert.equal(a.diagnostics.scene.objects.length, 2);
  assert.equal(
    diagnoseBundle({ ...a.bundle, video: Buffer.from(a.bundle.still) }).status,
    "refused",
  );
  const retained = new RetainedSelection();
  assert.throws(() => evidencePackage(a.bundle, retained), /unapproved_evidence/u);
  assert.equal(retained.choose(a.bundle, a.bundle.receipt.digest), true);
  assert.equal(
    JSON.stringify(evidencePackage(a.bundle, retained).record).includes(
      "the silence after a storm",
    ),
    false,
  );
});

test("mapped sensor binding survives full production, a localized change, and restoration", async (t) => {
  const opened = openCommission("sensor-wave", "point-field");
  if (opened.status === "blocked" && opened.reason === "mapping_runtime_unavailable") {
    t.skip(opened.reason);
    return;
  }
  assert.equal(opened.status, "opened");
  const { session } = opened;
  const baseline = await renderCommission(opened, planDigest(opened), signal());
  const { bundle } = baseline;
  assert.equal(bundle.program.seed, 19000);
  assert.equal(bundle.settings.count, 4);
  assert.equal(bundle.settings.workflow.syntheticInput?.kind, "synthetic_sensor");
  assert.equal(baseline.diagnostics.data?.seed, 19000);
  assert.deepEqual(revise(session, "only slow the unfolding"), ["outerSpeed"]);
  const changed = await renderCommission(
    { ...opened, plan: previewPlan(session) },
    planDigest({ ...opened, plan: previewPlan(session) }),
    signal(),
  );
  assert.equal(changed.bundle.receipt.mesh, bundle.receipt.mesh);
  assert.deepEqual(changed.bundle.settings.camera, bundle.settings.camera);
  assert.deepEqual(changed.bundle.program.palette, bundle.program.palette);
  assert.deepEqual(
    changed.bundle.settings.workflow.syntheticInput,
    bundle.settings.workflow.syntheticInput,
  );
  assert.notEqual(changed.bundle.receipt.video, bundle.receipt.video);
  assert.equal(changed.diagnostics.animation.frames, baseline.diagnostics.animation.frames);
  const stale = session.view();
  session.restore(0, stale);
  assert.throws(() => session.restore(0, stale), /stale_view/u);
  assert.deepEqual(render(session), bundle);
  assert.ok(verify(bundle));
  const retained = new RetainedSelection();
  assert.equal(retained.choose(bundle, bundle.receipt.digest), true);
  const packet = evidencePackage(bundle, retained);
  const recipe = packet.artifacts["recipe.json"];
  assert.equal(typeof recipe, "string");
  assert.match(String(recipe), /"mappingDigest"/u);
  assert.doesNotMatch(String(recipe), /four blue forms circle/u);
  assert.equal(session.history().revisions.length, 3);
});

test("withdrawn approval cannot publish a finished preview", async () => {
  const opened = openCommission("fold", "folded-forms");
  assert.equal(opened.status, "opened");
  const { session, plan } = opened;
  let active = true;
  await assert.rejects(
    renderApproved(
      session,
      plan.view,
      planDigest(opened),
      () => active,
      signal(),
      async (dialogue) => {
        active = false;
        return render(dialogue);
      },
    ),
    /dispatch_authorization_ended/u,
  );
  assert.equal(session.preview, null);
});

test("a restore point cannot discard unreconciled manual source", () => {
  const started = openCommission("fold", "folded-forms");
  assert.equal(started.status, "opened");
  const { session } = started;
  session.manualCode("motion-region", sha256("artist's source"), session.view());
  assert.throws(() => session.restore(0, session.view()), /manual_code_conflict/u);
  assert.equal(session.snapshot.regions[0]?.current, sha256("artist's source"));
});
