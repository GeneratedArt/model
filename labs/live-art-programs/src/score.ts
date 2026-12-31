import { structuredDigest } from "../../../packages/contracts/src/index.ts";

export type Control = "frequency" | "gain" | "pan" | "feedback" | "light";
export type Pass = "gratings" | "feedback" | "envelope-light";
export interface Cue {
  readonly sample: number;
  readonly control: Control;
  readonly value: number;
  readonly rampSamples: number;
}
export interface Score {
  readonly version: 1;
  readonly evidenceClass: "synthetic";
  readonly sampleRate: 44100 | 48000;
  readonly frames: number;
  readonly seed: number;
  readonly mute: boolean;
  readonly fps: readonly [number, number];
  readonly visual: readonly Pass[];
  readonly initial: Readonly<Record<Control, number>>;
  readonly cues: readonly Cue[];
  readonly editBoundaries: readonly number[];
}

const controlBounds: Readonly<Record<Control, readonly [number, number]>> = {
  frequency: [40, 8000],
  gain: [0, 320],
  pan: [-1000, 1000],
  feedback: [0, 850],
  light: [0, 800],
};

function closed<const Key extends string>(
  value: unknown,
  keys: readonly Key[],
  rule: string,
): Record<Key, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    throw new Error(rule);
  return value as Record<Key, unknown>;
}

function integer(n: unknown, low: number, high: number, rule: string): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < low || n > high)
    throw new Error(rule);
  return n;
}

function control(value: unknown): Control {
  if (typeof value !== "string" || !Object.hasOwn(controlBounds, value))
    throw new Error("unsupported_control");
  return value as Control;
}

function parameter(name: Control, n: unknown): number {
  return integer(
    n,
    ...controlBounds[name],
    name === "feedback" ? "feedback_budget" : "control_range",
  );
}

function entries(value: unknown, max: number, rule: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(rule);
  return value;
}

function decode(input: unknown): Score {
  const x = closed(
    input,
    [
      "version",
      "evidenceClass",
      "sampleRate",
      "frames",
      "seed",
      "mute",
      "fps",
      "visual",
      "initial",
      "cues",
      "editBoundaries",
    ],
    "score_fields",
  );
  if (x.version !== 1 || x.evidenceClass !== "synthetic" || typeof x.mute !== "boolean")
    throw new Error("score_version_or_source");
  if (x.sampleRate !== 44100 && x.sampleRate !== 48000) throw new Error("sample_rate");
  const frames = integer(x.frames, 256, x.sampleRate * 20, "score_frames");
  const [a, b] = entries(x.fps, 2, "frame_rate");
  const fps: [number, number] = [
    integer(a, 1, 120000, "frame_rate"),
    integer(b, 1, 5000, "frame_rate"),
  ];
  if (fps[0] / fps[1] < 1 || fps[0] / fps[1] > 120) throw new Error("frame_rate");
  const seen = new Set<Pass>();
  const visual = entries(x.visual, 3, "pass_budget").map((pass) => {
    if (pass !== "gratings" && pass !== "feedback" && pass !== "envelope-light")
      throw new Error("unsupported_pass");
    if (seen.has(pass)) throw new Error("duplicate_pass");
    seen.add(pass);
    return pass;
  });
  const init = closed(x.initial, Object.keys(controlBounds), "initial_controls");
  const initial: Score["initial"] = {
    frequency: parameter("frequency", init["frequency"]),
    gain: parameter("gain", init["gain"]),
    pan: parameter("pan", init["pan"]),
    feedback: parameter("feedback", init["feedback"]),
    light: parameter("light", init["light"]),
  };
  if (!seen.has("feedback") && initial.feedback !== 0) throw new Error("unused_feedback");
  const keys = new Set<Control>();
  let last = -1;
  const cues = entries(x.cues, 512, "cue_budget").map((item) => {
    const cue = closed(item, ["sample", "control", "value", "rampSamples"], "cue_fields");
    const sample = integer(cue["sample"], 0, frames - 1, "cue_time");
    const id = control(cue["control"]);
    if (sample < last || (sample === last && keys.has(id))) throw new Error("cue_order");
    if (sample !== last) keys.clear();
    keys.add(id);
    last = sample;
    if (id === "feedback" && !seen.has("feedback")) throw new Error("unused_feedback");
    return {
      sample,
      control: id,
      value: parameter(id, cue["value"]),
      rampSamples: integer(
        cue["rampSamples"],
        0,
        Math.min(x.sampleRate as number, frames - sample),
        "ramp_budget",
      ),
    };
  });
  last = -1;
  const editBoundaries = entries(x.editBoundaries, 32, "edit_budget").map((value) => {
    const at = integer(value, 0, frames - 1, "edit_time");
    if (at <= last) throw new Error("edit_order");
    last = at;
    return at;
  });
  return {
    version: 1,
    evidenceClass: "synthetic",
    sampleRate: x.sampleRate,
    frames,
    seed: integer(x.seed, 0, 0x7fffffff, "seed"),
    mute: x.mute,
    fps,
    visual,
    initial,
    cues,
    editBoundaries,
  };
}

export function parseScore(input: unknown) {
  const score = decode(input);
  const digest = structuredDigest("offline-av/v1/score", score);
  for (const cue of score.cues) Object.freeze(cue);
  Object.freeze(score.cues);
  Object.freeze(score.visual);
  Object.freeze(score.editBoundaries);
  Object.freeze(score.fps);
  Object.freeze(score.initial);
  return { score: Object.freeze(score), digest };
}

export function defaultScore(): Score {
  return {
    version: 1,
    evidenceClass: "synthetic",
    sampleRate: 48000,
    frames: 48000,
    seed: 972,
    mute: true,
    fps: [30000, 1001],
    visual: ["gratings", "feedback", "envelope-light"],
    initial: { frequency: 360, gain: 0, pan: -700, feedback: 450, light: 125 },
    cues: [
      { sample: 2400, control: "gain", value: 135, rampSamples: 480 },
      { sample: 12000, control: "light", value: 460, rampSamples: 960 },
      { sample: 24000, control: "pan", value: 650, rampSamples: 2400 },
      { sample: 36000, control: "gain", value: 0, rampSamples: 960 },
    ],
    editBoundaries: [0, 12000, 24000, 36000],
  };
}

/** A Session 09 boundary for already-authorized synthetic rather than raw observations. */
export function sensorCues(source: unknown, rate: unknown, frames: number): readonly Cue[] {
  if (rate !== 44100 && rate !== 48000) throw new Error("sample_rate");
  integer(frames, 256, rate * 20, "score_frames");
  const envelope = closed(
    source,
    ["evidenceClass", "timeBasis", "control", "points"],
    "derived_fields",
  );
  if (
    envelope["evidenceClass"] !== "synthetic" ||
    envelope["control"] !== "resonance" ||
    (envelope["timeBasis"] !== "observed-microseconds" &&
      envelope["timeBasis"] !== "synthetic-presentation-microseconds")
  )
    throw new Error("derived_authorization");
  let previous = -1;
  let gap = true;
  return entries(envelope["points"], 256, "cue_budget").flatMap((point) => {
    const row = closed(point, ["atUs", "hertz"], "derived_point");
    const time = integer(row["atUs"], 0, 20_000_000, "derived_time");
    const sample = Math.floor((time * rate) / 1_000_000);
    if (sample >= frames || sample <= previous) throw new Error("derived_order");
    previous = sample;
    const rampSamples = Math.min(128, frames - sample);
    if (row["hertz"] === null) {
      gap = true;
      return [{ sample, control: "gain", value: 0, rampSamples }] satisfies Cue[];
    }
    const hz = row["hertz"];
    if (typeof hz !== "number" || !Number.isFinite(hz) || hz < 40 || hz > 8000)
      throw new Error("derived_frequency");
    const value = parameter("frequency", Math.round(hz));
    const generated: Cue[] = [{ sample, control: "frequency", value, rampSamples }];
    if (gap) generated.push({ sample, control: "gain", value: 160, rampSamples });
    gap = false;
    return generated;
  });
}

export function sampleForFrame(frame: number, score: Score): number {
  const at = integer(frame, 0, 2_000_000, "frame_index");
  return Number(
    (BigInt(at) * BigInt(score.sampleRate) * BigInt(score.fps[1])) / BigInt(score.fps[0]),
  );
}
