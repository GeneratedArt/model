import assert from "node:assert/strict";
import { test } from "node:test";
import { contactSheet } from "../src/contact.ts";
import {
  compileStoryboard,
  orderActions,
  presentationTime,
  retime,
  sampleStory,
  timingCues,
  type Action,
  type Storyboard,
} from "../src/timeline.ts";

const first = {
  id: "opening",
  start: 0,
  end: 144,
  transition: "continuous",
  lens: "orthographic",
  caption: "Drift & return",
  origin: "artist-approved",
} as const;
const brief: Storyboard = {
  version: 1,
  approvedBrief: "sha256:" + "f".repeat(64),
  rate: { numerator: 24, denominator: 1 },
  frames: 144,
  loop: false,
  subjects: [{ id: "foil", box: [0.35, 0.35, 0.2, 0.2], keepInFrame: true }],
  shots: [first],
  actions: [],
  cues: [],
};
const move: Action = {
  id: "rise",
  target: "foil",
  channel: "y",
  length: 72,
  start: { kind: "at", frame: 0 },
  from: 0,
  to: -0.2,
  easing: "smooth",
  origin: "explicit",
};
const returnHome: Action = {
  ...move,
  id: "return",
  from: -0.2,
  to: 0,
  start: { kind: "after", action: "rise", offset: 0 },
};

test("six seconds at 24 fps has 144 distinct output times and a smooth closing boundary", () => {
  const story = compileStoryboard({ ...brief, loop: true, actions: [move, returnHome] });
  assert.equal(story.story.frames, 144);
  assert.deepEqual(sampleStory(story, 143).stamp, { numerator: 143, denominator: 24 });
  assert.throws(() => sampleStory(story, 144), /invalid_story_frame/u);
  assert.ok((sampleStory(story, 143).subjects.get("foil")?.y ?? -1) > -0.001);
  assert.deepEqual(presentationTime(143, { numerator: 30000, denominator: 1001 }), {
    numerator: 143143,
    denominator: 30000,
  });
});

test("still opening followed by object motion", () => {
  const story = compileStoryboard({
    ...brief,
    actions: [{ ...move, start: { kind: "at", frame: 24 } }],
  });
  assert.equal(sampleStory(story, 23).subjects.get("foil")?.y, 0);
  assert.equal(sampleStory(story, 60).subjects.get("foil")?.y, -0.1);
  assert.equal(sampleStory(story, 60, true).subjects.get("foil")?.y, 0);
});

test("dolly and turntable have independent camera and object channels", () => {
  const dolly = {
    ...move,
    id: "dolly",
    target: "camera",
    channel: "zoom",
    from: 1,
    to: 1.3,
  } as const;
  const spin = { ...move, id: "turn", channel: "angle", from: 0, to: 360 } as const;
  const cameraOnly = compileStoryboard({ ...brief, actions: [dolly] });
  assert.equal(sampleStory(cameraOnly, 36).camera.zoom, 1.15);
  assert.equal(sampleStory(cameraOnly, 36).subjects.get("foil")?.angle, 0);
  const objectOnly = compileStoryboard({ ...brief, actions: [spin] });
  assert.equal(sampleStory(objectOnly, 36).camera.zoom, 1);
  assert.equal(sampleStory(objectOnly, 36).subjects.get("foil")?.angle, 180);
});

test("an intentional cut permits a pose jump and retains identity and cues", () => {
  const end = {
    ...first,
    id: "reverse",
    start: 72,
    transition: "cut",
    caption: "Reverse",
  } as const;
  const stay = {
    ...move,
    id: "hold",
    length: 60,
    start: { kind: "at", frame: 72 },
    from: 0.15,
    to: 0.15,
    easing: "hold",
  } as const;
  const story = compileStoryboard({
    ...brief,
    shots: [{ ...first, end: 72 }, end],
    actions: [move, stay],
    cues: [{ id: "tick", frame: 72, origin: "explicit" }],
  });
  const boundary = sampleStory(story, 72);
  assert.equal(boundary.shot.transition, "cut");
  assert.deepEqual(boundary.cues, ["tick"]);
  assert.equal(boundary.subjects.get("foil")?.y, 0.15);
  assert.match(contactSheet(story, [0, 72]).svg, /3\.000s · Reverse/u);
  assert.match(contactSheet(story, [0]).svg, /Drift &amp; return/u);
});

test("simultaneous material action and dependency-local retime", () => {
  const light = {
    ...move,
    id: "light",
    channel: "light",
    length: 48,
    from: 1,
    to: 0.5,
    start: { kind: "with", action: "rise", offset: 0 },
  } as const;
  const camera = {
    ...move,
    id: "pan",
    target: "camera",
    channel: "x",
    length: 24,
    to: 0.1,
    start: { kind: "at", frame: 112 },
  } as const;
  const story = compileStoryboard({
    ...brief,
    actions: [move, { ...returnHome, length: 48 }, light, camera],
  });
  assert.equal(sampleStory(story, 24).subjects.get("foil")?.light, 0.75);
  const edit = retime(story, story.digest, "rise", 60);
  assert.deepEqual(
    edit.invalidated.map(({ id }) => id),
    ["rise", "return"],
  );
  assert.equal(
    retime(edit.revised, edit.inverse.digest, edit.inverse.id, edit.inverse.length).revised.digest,
    story.digest,
  );
});

test("contradictory claims on one track and cyclic starts are refused", () => {
  assert.throws(
    () =>
      compileStoryboard({
        ...brief,
        actions: [move, { ...returnHome, start: { kind: "at", frame: 64 } }],
      }),
    /contradictory_overlap/u,
  );
  assert.throws(
    () =>
      compileStoryboard({
        ...brief,
        actions: [{ ...move, start: { kind: "after", action: "return", offset: 0 } }, returnHome],
      }),
    /cyclic_timing/u,
  );
});

test("impossible lens framing, drift and failed loop velocity are visible", () => {
  assert.throws(
    () => compileStoryboard({ ...brief, actions: [{ ...move, to: -0.8 }] }),
    /subject_outside_frame/u,
  );
  assert.throws(
    () =>
      compileStoryboard({
        ...brief,
        loop: true,
        actions: [{ ...move, easing: "linear" }, returnHome],
      }),
    /loop_join_discontinuity/u,
  );
  assert.throws(
    () => compileStoryboard({ ...brief, shots: [{ ...first, end: 143 }] }),
    /invalid_shot_coverage/u,
  );
  assert.deepEqual(
    timingCues("First foil for 24 frames, then camera, eventually something").map(
      ({ status }) => status,
    ),
    ["parsed", "parsed", "unresolved"],
  );
});

test("controlled clauses compile to reviewed dependencies and a return path", () => {
  const action = {
    id: "rise",
    target: "foil",
    channel: "y",
    from: 0,
    to: -0.2,
    easing: "smooth",
  } as const;
  const light = { ...action, id: "shade", channel: "light", from: 1, to: 0.9 } as const;
  const back = { ...action, id: "close", from: -0.2, to: 0 } as const;
  const actions = orderActions(
    "First rise for 36 frames, overlap shade, return close for 36 frames",
    [action, light, back],
    36,
  );
  const story = compileStoryboard({ ...brief, actions });
  assert.deepEqual(
    story.ranges.map(({ id, start }) => [id, start]),
    [
      ["rise", 0],
      ["shade", 0],
      ["close", 36],
    ],
  );
  assert.throws(() => orderActions("Then rise", [action], 36), /timing_sequence_missing_anchor/u);
});

test("contact sheets retain shot and time while reduced motion omits trails", () => {
  const story = compileStoryboard({ ...brief, actions: [move, returnHome] });
  const scenic = contactSheet(story, [36, 72]);
  assert.match(scenic.svg, /data-frame="36"/u);
  assert.match(scenic.svg, /data-path="foil"/u);
  assert.equal(scenic.timeline, story.digest);
  assert.doesNotMatch(contactSheet(story, [36, 72], true).svg, /<polyline/u);
});
