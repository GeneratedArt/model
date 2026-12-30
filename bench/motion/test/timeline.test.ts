import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareLoop,
  loopPose,
  present,
  simulate,
  validateTimeline,
  type Timeline,
} from "../src/timeline.ts";

const trace: Timeline = {
  version: 1,
  ticks: 120,
  tickRate: 120,
  seed: 123,
  initialViewport: [64, 42],
  events: [
    { tick: 0, order: 0, kind: "pointer", phase: "down", id: 0, x: 1000, y: 500 },
    { tick: 15, order: 1, kind: "touch", phase: "down", id: 1, x: 64000, y: 400 },
    { tick: 19, order: 2, kind: "touch", phase: "cancel", id: 1, x: 64000, y: 400 },
    { tick: 21, order: 3, kind: "pointer", phase: "move", id: 0, x: 24000, y: 8000 },
    { tick: 24, order: 4, kind: "midi", value: 64 },
    { tick: 28, order: 5, kind: "envelope", value: 40000 },
    { tick: 35, order: 6, kind: "pointer", phase: "up", id: 0, x: 24000, y: 8000 },
    { tick: 40, order: 7, kind: "key", key: "Right", down: true },
    { tick: 50, order: 8, kind: "key", key: "Right", down: false },
    { tick: 60, order: 9, kind: "resize", width: 96, height: 72 },
    { tick: 68, order: 10, kind: "context", state: "lost" },
    { tick: 74, order: 11, kind: "context", state: "restored" },
  ],
};
test("24, 30 and 60 display rates preserve fixed checkpoints, including a lost display frame", () => {
  const states = simulate(trace);
  for (const fps of [24, 30, 60] as const) {
    const schedule = present(states, fps, [2, 3]);
    assert.deepEqual(
      schedule.frames.find(({ tick }) => tick === 60),
      states.samples[60],
    );
    assert.equal(
      schedule.frames.some(({ tick }) => tick === (2 * 120) / fps),
      false,
    );
  }
  assert.equal(states.samples[19]?.contacts, 1);
  assert.equal(states.samples[70]?.available, false);
  assert.equal(states.samples[74]?.generation, 1);
  assert.equal(states.samples[74].energy, 0);
  assert.equal(present(states, 24, [], true).frames.length, 1);
  assert.deepEqual(simulate(trace).samples, states.samples);
});
test("missing releases and unordered input fail separately from animation timing", () => {
  const events = trace.events
    .filter(({ order }) => order !== 2)
    .map((e, order) => ({ ...e, order }));
  assert.throws(() => validateTimeline({ ...trace, events }), /input_release_missing/u);
  assert.throws(
    () => validateTimeline({ ...trace, events: [...trace.events].reverse() }),
    /unordered_input/u,
  );
  const c = new AbortController();
  c.abort();
  assert.throws(() => simulate(trace, c.signal), { name: "AbortError" });
});
test("periodic pose and velocity close while the intentional bad seam differs", () => {
  const a = loopPose(0, 120),
    b = loopPose(120, 120);
  assert.deepEqual(compareLoop(a, b), { position: 0, velocity: 0, passes: true });
  assert.equal(compareLoop(a, loopPose(119, 120)).passes, false);
  assert.equal(compareLoop(a, { ...b, vx: b.vx + 0.1 }).passes, false);
});
