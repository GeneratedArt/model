import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { generate } from "../src/profiles.ts";
import {
  boundary,
  makeSensorSound,
  parseSensorTimeline,
  raster,
  SENSOR_SIZE,
  sensorRects,
} from "../src/sensor-score.ts";

function original() {
  const result = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      [
        "import json,sys",
        'sys.path.insert(0,"apps/art-inputs")',
        "from bootstrap import connect",
        "connect()",
        "from timeline import assemble,default_recipe",
        "print(json.dumps(assemble(default_recipe())))",
      ].join("\n"),
    ],
    { encoding: "utf8", timeout: 4000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return parseSensorTimeline(JSON.parse(result.stdout) as unknown);
}

test("video and Rust audio cues use the same rational frame lattice", () => {
  const fixture = original();
  assert.equal(boundary(90), 144144);
  const compiled = makeSensorSound(fixture);
  const valid = new Set(fixture.timeline.map(({ sample }) => sample));
  assert.ok(compiled.cueSheet.length > 40);
  assert.ok(compiled.gapStarts.length > 0);
  assert.ok(compiled.cueSheet.every(({ sample }) => valid.has(sample)));
  for (const { layer, sample } of compiled.gapStarts) {
    assert.ok(
      compiled.cueSheet.some(
        (c) =>
          c.layer === layer &&
          c.sample === sample &&
          c.control === "gain" &&
          c.value === 0 &&
          c.rampSamples === 0,
      ),
    );
  }
  assert.ok(compiled.cueSheet.some((cue) => cue.control === "gain" && cue.value > 0));
  const muted = makeSensorSound({ ...fixture, mute: true });
  assert.ok(muted.cueSheet.every((cue) => cue.control !== "gain" || cue.value === 0));
  assert.equal(muted.clock.mute, true);
});

test("one changed reading cannot repaint another independently seeded region", () => {
  const fixture = original();
  const frame = fixture.timeline[24];
  assert.ok(frame && frame.tiles[0]?.value !== null);
  const revised = {
    ...frame,
    tiles: frame.tiles.map((tile, i) =>
      i === 0 ? { state: "defined" as const, value: 1000, uncertainty: null } : tile,
    ),
  };
  const expected = raster(sensorRects(fixture, frame));
  const changed = raster(sensorRects(fixture, revised));
  let edits = 0;
  for (const [offset, byte] of expected.entries()) {
    if (changed[offset] === byte) continue;
    const pixel = Math.floor(offset / 3);
    const x = pixel % SENSOR_SIZE[0],
      y = Math.floor(pixel / SENSOR_SIZE[0]);
    assert.ok(x < 96 && y < 108);
    edits++;
  }
  assert.ok(edits > 100);
});

test("the Hydra export accepts a bounded sample clock and publishes actual visual cue tracks", () => {
  const compiled = makeSensorSound(original());
  const source = generate("hydra", compiled.clock);
  assert.match(source, /function commitArtworkSample/u);
  assert.match(source, /sample >= 144144/u);
  assert.match(source, /const artworkLight = \[\[\d+,\d+,0\]/u);
  assert.match(source, /brightness\(\(\) => artworkValue/u);
  assert.doesNotMatch(source, /getUserMedia|fetch\(|WebSocket|initCam/u);
});

test("reject malformed scores that could invent samples or draw measured-looking gaps", () => {
  const fixture = original();
  const first = fixture.timeline[0];
  assert.ok(first);
  const envelope = {
    version: 1,
    evidenceClass: "synthetic",
    clock: { rate: 48000, fps: [30000, 1001], frames: 90 },
    seed: fixture.seed,
    mute: fixture.mute,
    hues: fixture.hues,
    timeline: fixture.timeline,
    reports: fixture.hues.map(() => ({})),
  };
  assert.throws(
    () =>
      parseSensorTimeline({
        ...envelope,
        timeline: [{ ...first, sample: 1 }, ...fixture.timeline.slice(1)],
      }),
    /sensor_frame_lattice/u,
  );
  const tiles = first.tiles.map((tile, i) =>
    i === 0 ? { state: "missing", value: 0, uncertainty: null } : tile,
  );
  assert.throws(
    () =>
      parseSensorTimeline({
        ...envelope,
        timeline: [{ ...first, tiles }, ...fixture.timeline.slice(1)],
      }),
    /sensor_missing_has_value/u,
  );
});
