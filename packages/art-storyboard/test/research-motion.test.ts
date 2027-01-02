import assert from "node:assert/strict";
import { test } from "node:test";
import { rejectFrozenMotion, shotMotion } from "../src/research-motion.ts";
import type { Action, Storyboard } from "../src/timeline.ts";

test("motion spans preserve still openings, exclude cuts and test in-shot movement", () => {
  const make = (id: string, start: number, from: number, to: number): Action => ({
    id,
    target: "shape",
    channel: "x",
    start: { kind: "at", frame: start },
    length: 1,
    from,
    to,
    easing: "linear",
    origin: "artist-approved",
  });
  const story: Storyboard = {
    version: 1,
    approvedBrief: "sha256:" + "1".repeat(64),
    rate: { numerator: 24, denominator: 1 },
    frames: 9,
    loop: false,
    subjects: [{ id: "shape", box: [0.2, 0.2, 0.1, 0.1], keepInFrame: true }],
    shots: [
      {
        id: "open",
        start: 0,
        end: 5,
        transition: "continuous",
        lens: "orthographic",
        caption: "Hold before moving",
        origin: "artist-approved",
      },
      {
        id: "next",
        start: 5,
        end: 9,
        transition: "cut",
        lens: "orthographic",
        caption: "The next passage",
        origin: "artist-approved",
      },
    ],
    actions: [
      make("move-a", 2, 0, 0.3),
      make("end-on-cut", 4, 0.3, 0.5),
      make("move-b", 6, 0.5, 0.3),
    ],
    cues: [],
  };
  const motion = shotMotion(story);
  assert.deepEqual(motion.moving, [
    [2, 4],
    [6, 8],
  ]);
  assert.deepEqual(motion.cuts, [5]);
  assert.doesNotThrow(() =>
    rejectFrozenMotion(motion, ["a", "a", "a", "b", "b", "c", "c", "d", "d"]),
  );
  assert.throws(
    () => rejectFrozenMotion(motion, ["a", "a", "a", "b", "b", "c", "c", "c", "c"]),
    /frozen_requested_motion/,
  );
});
