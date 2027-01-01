import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultScore, parseScore, sampleForFrame, sensorCues } from "../src/score.ts";
import { generate, profiles } from "../src/profiles.ts";
import { Performance } from "../src/performance.ts";

test("the closed score rejects unsupported inputs, runaway feedback and nonfinite controls", () => {
  const good = defaultScore();
  assert.throws(() => parseScore({ ...good, input: "camera" }), /score_fields/);
  assert.throws(() => parseScore({ ...good, visual: ["camera"] }), /unsupported_pass/);
  assert.throws(
    () => parseScore({ ...good, initial: { ...good.initial, feedback: 999 } }),
    /feedback_budget/,
  );
  assert.throws(
    () => parseScore({ ...good, cues: [{ ...good.cues[0], value: NaN }] }),
    /control_range/,
  );
  assert.throws(() => parseScore({ ...good, cues: [...good.cues].reverse() }), /cue_order/);
  assert.throws(() => parseScore({ ...good, editBoundaries: [0, 0] }), /edit_order/);
  assert.equal(parseScore(good).digest, parseScore(structuredClone(good)).digest);
});

test("capture-free fixed operators preserve the language and host boundaries", () => {
  const score = defaultScore();
  assert.match(generate("hydra", score), /blend\(src\(o0\), 0.450\)/);
  assert.doesNotMatch(generate("hydra", score), /initCam|initScreen|fetch\(/);
  assert.match(generate("supercollider", score), /SynthDef\(\\originalResonator/);
  assert.doesNotMatch(generate("supercollider", score), /\.boot|SoundIn|\.play/);
  assert.match(generate("faust", score), /os\.osc\(freq\)/);
  assert.match(generate("faust", score), /signal = .* \* 0;/);
  assert.equal(profiles.supercollider.qualification, "source-fixture");
  const source: unknown = JSON.parse(generate("web-audio", score));
  assert.deepEqual(source, { format: "offline-webaudio/v1", score });
});

test("a synthetic sensor gap emits silence while preserving later cue times", () => {
  const source = {
    evidenceClass: "synthetic",
    timeBasis: "observed-microseconds",
    control: "resonance",
    points: [
      { atUs: 50_000, hertz: 230.4 },
      { atUs: 100_000, hertz: null },
      { atUs: 150_000, hertz: 260.7 },
    ],
  };
  const cues = sensorCues(source, 48000, 48000);
  assert.deepEqual(
    cues.map(({ sample, control, value }) => [sample, control, value]),
    [
      [2400, "frequency", 230],
      [2400, "gain", 160],
      [4800, "gain", 0],
      [7200, "frequency", 261],
      [7200, "gain", 160],
    ],
  );
  assert.throws(
    () => sensorCues({ ...source, evidenceClass: "live" }, 48000, 48000),
    /authorization/,
  );
  assert.throws(
    () => sensorCues({ ...source, points: source.points.toReversed() }, 48000, 48000),
    /order/,
  );
  parseScore({ ...defaultScore(), cues });
});

const trusted = async (_candidate: unknown, digest: string) => ({
  outcome: "verified" as const,
  digest,
  finite: true,
  peak: 0.31,
});

test("a failed edit retains the last valid candidate and a cue-boundary undo", async () => {
  const original = defaultScore(),
    candidate = { ...original, initial: { ...original.initial, light: 511 } };
  const edited = parseScore(candidate).digest;
  const baseline = parseScore(original).digest;
  const perf = new Performance(original);
  assert.equal(await perf.stage(candidate, 12000, trusted), true);
  assert.equal(
    await perf.stage(candidate, 24000, async (_score, digest) => ({
      outcome: "verified",
      digest,
      finite: false,
      peak: NaN,
    })),
    false,
  );
  assert.equal(perf.status.staged, 12000);
  perf.advance(4000);
  perf.advance(4000);
  perf.advance(3999);
  perf.pause();
  assert.deepEqual(perf.advance(8), []);
  perf.pause(false);
  assert.deepEqual(perf.advance(8), [
    { from: 11999, to: 12000, digest: baseline },
    { from: 12000, to: 12007, digest: edited },
  ]);
  assert.equal(perf.rollback(24000), true);
  for (let i = 0; i < 3; i++) perf.advance(4000);
  assert.equal(perf.status.current, baseline);
});

test("block-size changes and dropped presentation frames cannot change canonical cursor time", async () => {
  const score = defaultScore();
  const regular = new Performance(score),
    dropped = new Performance(score);
  for (let i = 0; i < 6; i++) regular.advance(2000);
  for (let i = 0; i < 3; i++) dropped.advance(4000);
  for (let i = 0; i <= 7; i++) regular.display(i);
  dropped.display(0);
  dropped.display(7);
  assert.equal(dropped.status.droppedFrames, 6);
  assert.equal(regular.status.cursor, dropped.status.cursor);
  assert.equal(regular.status.current, dropped.status.current);
  assert.equal(sampleForFrame(107892, score), 172799827);
});

test("late display frames read historical committed score, never a future candidate", async () => {
  const base = defaultScore();
  const next = { ...base, initial: { ...base.initial, light: 543 } };
  const flow = new Performance(base);
  assert.equal(await flow.stage(next, 12000, trusted), true);
  flow.advance(4096);
  assert.equal(flow.display(8).basis, "unrendered-presentation");
  flow.advance(4096);
  flow.advance(4096);
  flow.advance(4096);
  assert.equal(flow.display(9).digest, parseScore(next).digest);

  const delayed = new Performance(base);
  await delayed.stage(next, 12000, trusted);
  for (let i = 0; i < 4; i++) delayed.advance(4096);
  assert.equal(delayed.display(1).digest, parseScore(base).digest);
  assert.equal(delayed.display(9).digest, parseScore(next).digest);
  assert.equal(delayed.status.droppedFrames, 8);
});

test("profile plans distinguish host availability from measured rendering", async () => {
  const { profilePlan } = await import("../src/qualification.ts");
  const missing = {
    "hydra-synth": false,
    sclang: false,
    scsynth: false,
    faust: false,
    "offline-audio-context": false,
  } as const;
  const score = defaultScore();
  const hydra = profilePlan("hydra", score, missing);
  assert.equal(hydra.status, "runtime-unavailable");
  assert.deepEqual(
    hydra.cues.map(({ control }) => control),
    ["light"],
  );
  const sc = profilePlan("supercollider", score, { ...missing, sclang: true });
  assert.deepEqual(sc.missing, ["scsynth"]);
  assert.deepEqual(
    sc.cues.filter(({ control }) => control === "gain").map(({ value }) => value),
    [0, 0],
  );
  const faust = profilePlan("faust", score, { ...missing, faust: true });
  assert.equal(faust.status, "runtime-present-execution-unmeasured");
  assert.equal(faust.fallback, "silent-static");
});
