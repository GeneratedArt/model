import assert from "node:assert/strict";
import { test } from "node:test";
import { comparePixels, controlsAt, parseTrack, referencePixel, TILE } from "../src/reactive.ts";
import { renderReactiveEvidence } from "../src/reactive-device.ts";

const pattern = {
  version: 1,
  evidenceClass: "synthetic",
  sampleRate: 48000,
  frames: 96000,
  hopSamples: 600,
  windowSamples: 1024,
  frequenciesHz: [183, 277, 368, 667],
  points: Array.from({ length: 160 }, (_, i) => ({
    sample: i * 600,
    envelope: (i % 7) * 0.036,
    bands: [(i % 9) * 0.02, (i % 5) * 0.04, (i % 4) * 0.065, 0.2],
  })),
};

test("the shader input follows prior sample-clock measurements only", () => {
  const track = parseTrack(pattern);
  assert.deepEqual(controlsAt(track, 1199, false).color, [0.06, 0.12, 0.195]);
  assert.deepEqual(controlsAt(track, 95999, true), { phase: 0, energy: 0, color: [0, 0, 0] });
  assert.throws(() => controlsAt(track, 96000, false), /reactive_range/u);
  const displaced = [{ ...pattern.points[0], sample: 1 }, ...pattern.points.slice(1)];
  assert.throws(() => parseTrack({ ...pattern, points: displaced }), /reactive_sample_order/u);
  assert.throws(
    () => parseTrack({ ...pattern, evidenceClass: "live" }),
    /reactive_source_or_clock/u,
  );
  const invalid = [{ ...pattern.points[0], envelope: Infinity }, ...pattern.points.slice(1)];
  assert.throws(() => parseTrack({ ...pattern, points: invalid }), /reactive_range/u);
});

test("blank and damaged GPU evidence fail comparison", () => {
  const values = controlsAt(parseTrack(pattern), 1200, false);
  const correct = Array.from({ length: TILE[0] * TILE[1] }, (_, i) =>
    referencePixel(i % TILE[0], Math.floor(i / TILE[0]), values),
  ).flat();
  assert.equal(comparePixels(correct, values).status, "match");
  assert.equal(comparePixels(correct.fill(0), values).status, "drift");
  assert.throws(() => comparePixels([NaN], values), /invalid_reactive_readback/u);
});

test(
  "offline WebGL executes the reactive fragment shader and replays after dropped frames",
  {
    skip: process.env["GART_RUN_AV_BROWSER"] === "1" ? false : "opt-in sandboxed offline Chromium",
  },
  async () => {
    const report = await renderReactiveEvidence(pattern);
    assert.equal(report.outcome, "observed");
    const observations = report.observations;
    assert.equal(observations.length, 4);
    assert.ok(observations.every(({ comparison }) => comparison.status === "match"));
    assert.notEqual(observations[0]?.digest, observations[1]?.digest);
    assert.notEqual(observations[1]?.digest, observations[2]?.digest);
    assert.equal(observations[2]?.digest, observations[3]?.digest);
    assert.deepEqual(
      observations.map(({ frame }) => frame),
      [0, 9, 47, 47],
    );
  },
);
