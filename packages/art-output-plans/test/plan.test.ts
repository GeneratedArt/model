import assert from "node:assert/strict";
import { test } from "node:test";
import { approveBrief } from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { selectDirection } from "../../../research/art-direction/src/direction.ts";
import { buildPlan, dispatchPlan, type PlanRequest } from "../src/plan.ts";
import { buildWorkflow, dispatchWorkflow, outputFor } from "../src/workflow.ts";

const selected = selectDirection(
  approveBrief(
    parseBrief(
      "three blue forms, quiet storm, slowly unfold, empty centre, no red, no flashing, six-second loop",
      "en",
    ),
    1,
  ),
  "flow-lines",
);
const base = {
  targetVersion: 1,
  camera: "front",
  width: 960,
  height: 540,
  frameAtMs: 2000,
  requestedBudgetMs: 10000,
  rightsDigest: `sha256:${"a".repeat(64)}`,
} as const;
const requests = [
  ["code", "editable_code", "editable_program"],
  ["raster", "procedural_still", "raster_still"],
  ["svg", "editable_vector", "editable_svg"],
  ["scene3d", "editable_scene", "navigable_scene"],
  ["video", "procedural_video", "encoded_video"],
] as const;

test("five media retain the same three subjects, colour exclusions and timing order", () => {
  for (const [medium, method, artifact] of requests) {
    const plan = buildPlan(selected, { ...base, medium, method });
    assert.equal(plan.artifact, artifact);
    assert.deepEqual(
      plan.anchors.subjects.map(({ id }) => id),
      ["form-1", "form-2", "form-3"],
    );
    assert.deepEqual(plan.anchors.palette, ["blue"]);
    assert.deepEqual(plan.anchors.excludedColours, ["red"]);
    assert.equal(plan.anchors.centreEmpty, true);
    assert.deepEqual(plan.timeline, {
      startStill: true,
      motion: "unfold",
      outerSpeed: null,
      loop: true,
      flashing: false,
    });
    assert.deepEqual([plan.width, plan.height], [960, 540]);
    assert.deepEqual(plan.unresolved, []);
    if (medium === "video") assert.equal(plan.frameCount, 180);
  }
});

test("camera changes affect projection and encoding, leaving geometry reusable", () => {
  const request = { ...base, medium: "video", method: "procedural_video" } as const;
  const before = buildPlan(selected, request);
  const after = buildPlan(selected, { ...request, camera: "top" });
  assert.equal(before.jobs[0]?.id, after.jobs[0]?.id);
  assert.notEqual(before.jobs[1]?.id, after.jobs[1]?.id);
  assert.notEqual(before.jobs[3]?.id, after.jobs[3]?.id);
});

test("refuses substitution, stale approval and missing or oversized targets", async () => {
  const still = { ...base, medium: "svg", method: "editable_vector", frameAtMs: null } as const;
  const blocked = buildPlan(selected, still);
  assert.deepEqual(blocked.unresolved, ["select_frame"]);
  assert.throws(
    () => buildPlan(selected, { ...base, medium: "scene3d", method: "procedural_still" }),
    /incompatible_method/u,
  );
  assert.throws(
    () => buildPlan(selected, { ...still, targetVersion: 2 } as unknown as PlanRequest),
    /unknown_target_version/u,
  );
  assert.throws(
    () =>
      buildPlan(selected, {
        ...base,
        medium: "video",
        method: "procedural_video",
        width: 8192,
        height: 8192,
      }),
    /video_budget_exceeded/u,
  );
  await assert.rejects(
    dispatchPlan(
      selected,
      still,
      "old",
      () => true,
      async () => assert.fail(),
      new AbortController().signal,
    ),
    /stale_plan_approval/u,
  );
  await assert.rejects(
    dispatchPlan(
      selected,
      still,
      blocked.digest,
      () => true,
      async () => assert.fail(),
      new AbortController().signal,
    ),
    /plan_needs_review/u,
  );
  const ready = { ...still, frameAtMs: 0 };
  const eligible = buildPlan(selected, ready);
  await assert.rejects(
    dispatchPlan(
      selected,
      ready,
      eligible.digest,
      () => false,
      async () => assert.fail(),
      new AbortController().signal,
    ),
    /dispatch_denied/u,
  );
  await assert.rejects(
    dispatchPlan(
      selected,
      ready,
      eligible.digest,
      () => true,
      async () => assert.fail(),
      AbortSignal.abort(new Error("cancelled")),
    ),
    /cancelled/u,
  );
  assert.equal(
    await dispatchPlan(
      selected,
      ready,
      eligible.digest,
      () => true,
      async (plan) => plan.artifact,
      new AbortController().signal,
    ),
    "editable_svg",
  );
});

test("a portrait adaptation fits locked aspect without stretching subject geometry", () => {
  const wide = selectDirection(
    approveBrief(parseBrief("three blue forms, 16:9", "en"), 1),
    "flow-lines",
  );
  const portrait = buildPlan(wide, {
    ...base,
    medium: "raster",
    method: "procedural_still",
    width: 540,
    height: 960,
  });
  assert.equal(portrait.fit, "contain");
  assert.deepEqual(portrait.losses, ["letterboxed_to_preserve_aspect"]);
  assert.deepEqual(
    portrait.anchors.subjects.map(({ geometry }) => geometry),
    ["line", "line", "line"],
  );
});

test("workflow shares anchors and schedules separately authorized sample-exact audio", async () => {
  const outputs = requests.map(([medium, method]) => ({
    ...base,
    medium,
    method,
    framesPerSecond: 12,
  }));
  const request = {
    version: 1,
    seed: 14,
    outputs,
    audiovisual: {
      audioDigest: base.rightsDigest,
      audioRightsDigest: `sha256:${"b".repeat(64)}`,
      sampleRate: 48000,
    },
  } as const;
  const workflow = buildWorkflow(selected, request);
  assert.equal(workflow.plans.length, 5);
  assert.equal(new Set(workflow.plans.map(({ anchors }) => anchors.seedDomain)).size, 1);
  assert.equal(workflow.soundtrack?.expectedSamples, 288000);
  const video = outputFor(workflow, "video");
  assert.equal(video.frameCount, 72);
  assert.deepEqual(
    workflow.soundtrack.after,
    video.jobs.slice(-1).map(({ id }) => id),
  );
  assert.throws(
    () => buildWorkflow(selected, { ...request, outputs: [outputs[0]!] }),
    /invalid_audiovisual_plan/u,
  );
  const signal = new AbortController();
  await assert.rejects(
    dispatchWorkflow(
      selected,
      request,
      workflow.digest,
      () => true,
      async () => {
        signal.abort(new Error("late-work"));
        return "discard";
      },
      signal.signal,
    ),
    /late-work/u,
  );
});
