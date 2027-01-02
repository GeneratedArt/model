import assert from "node:assert/strict";
import { test } from "node:test";
import { motionFieldAt } from "../src/field.ts";
import { motionAt, motionTransport, prepareMotion } from "../src/replay.ts";
import { type Timeline } from "../src/timeline.ts";

const rate = { numerator: 30000, denominator: 1001 };
const trace: Timeline = {
  version: 1,
  tickRate: 120,
  ticks: 193,
  seed: 70,
  initialViewport: [96, 64],
  events: [
    { tick: 8, order: 0, kind: "pointer", phase: "down", id: 0, x: 54000, y: 12000 },
    { tick: 24, order: 1, kind: "envelope", value: 36000 },
    { tick: 40, order: 2, kind: "pointer", phase: "up", id: 0, x: 54000, y: 12000 },
    { tick: 42, order: 3, kind: "midi", value: 24 },
    { tick: 60, order: 4, kind: "resize", width: 128, height: 72 },
    { tick: 80, order: 5, kind: "context", state: "lost" },
    { tick: 88, order: 6, kind: "context", state: "restored" },
  ],
};

test("a rational presentation time interpolates physical state without advancing by display frames", () => {
  const ready = prepareMotion(trace, 48, rate);
  const known = motionAt(ready.replay, 5, rate);
  assert.equal(known.tick, 20);
  assert.equal(known.remainder, 600);
  assert.deepEqual(known.stamp, { numerator: 5005, denominator: 30000 });
  const a = ready.replay.samples[20],
    b = ready.replay.samples[21];
  assert.ok(a && b);
  assert.ok(Math.abs(known.displacement - ((a.x * 0.98 + b.x * 0.02) / 32768 - 1)) < 1e-12);
  assert.equal(motionAt(ready.replay, 20, rate).available, false);
  assert.equal(motionAt(ready.replay, 22, rate).generation, 1);
  assert.throws(
    () => prepareMotion({ ...trace, ticks: 192 }, 48, rate),
    /motion_trace_duration_mismatch/u,
  );
});

test("pause, seek and reduced motion preserve the archived state and skip no input", () => {
  const ready = prepareMotion(trace, 48, rate);
  const cursor = motionTransport(ready);
  cursor.play();
  cursor.advance();
  const stopped = cursor.pause();
  assert.deepEqual(cursor.advance(), stopped);
  assert.equal(cursor.seek(15).state.inputCount, 5);
  assert.deepEqual(cursor.seek(22).state, motionAt(ready.replay, 22, rate));
  cursor.seek(46);
  cursor.play();
  assert.equal(cursor.advance().playing, false);
  assert.equal(cursor.advance().index, 47);
  const reduced = motionTransport(ready, true);
  assert.deepEqual(reduced.seek(22).state, motionAt(ready.replay, 0, rate));
  assert.equal(reduced.play().playing, false);
});

test("particle feedback uses fixed ticks, separates dropped presentation and clears on loss", () => {
  const prepared = prepareMotion(trace, 48, rate);
  const options = { width: 24, height: 16, particles: 12, seed: 27 };
  const frame = motionAt(prepared.replay, 12, rate);
  const sought = motionFieldAt(prepared.replay, frame.tick, options);
  assert.notEqual(sought.digest, motionFieldAt(prepared.replay, 12, options).digest);
  assert.equal(sought.digest, motionFieldAt(prepared.replay, frame.tick, options).digest);
  const lost = motionFieldAt(prepared.replay, 84, options);
  assert.equal(lost.ready, false);
  assert.equal(lost.values.some(Boolean), false);
  const restored = motionFieldAt(prepared.replay, 88, options);
  assert.equal(restored.generation, 1);
  assert.ok(restored.values.some(Boolean));
  assert.equal(restored.memoryBytes, 768);
  assert.throws(() => motionFieldAt(prepared.replay, 50, options, AbortSignal.abort()), {
    name: "AbortError",
  });
});

test("24, 30 and 60 fps replay the same camera inputs and field at shared times", () => {
  const options = { width: 24, height: 16, particles: 12, seed: 27 };
  const session = { ...trace, ticks: 240 };
  const halfSecondSteps = [0, 1, 3];
  const runs = [24, 30, 60].map((fps) => {
    const prepared = prepareMotion(session, 2 * fps, { numerator: fps, denominator: 1 });
    const cursor = motionTransport(prepared);
    const states = halfSecondSteps.map((step) => {
      // Half seconds are exactly present on all three lattices, with dropped display frames.
      const { state } = cursor.seek((step * fps) / 2);
      return {
        tick: state.tick,
        displacement: state.displacement,
        viewport: state.viewport,
        generation: state.generation,
        field: motionFieldAt(prepared.replay, state.tick, options).digest,
      };
    });
    return { trace: prepared.replay.samples, states };
  });
  assert.deepEqual(runs[0], runs[1]);
  assert.deepEqual(runs[1], runs[2]);
});
