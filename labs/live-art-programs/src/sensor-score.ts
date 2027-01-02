import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { encodePng } from "../../../bench/browser/src/png.ts";
import { fieldColour } from "../../../packages/field-colour/src/palette.ts";
import { studyPalette } from "../../../packages/field-colour/src/studies.ts";
import { parseScore, sampleForFrame, type Cue, type Score } from "./score.ts";

export const SENSOR_SIZE = [384, 216] as const;
const CELL = [96, 108] as const;
const STATES = ["defined", "estimated", "clipped", "missing", "stale", "awaiting"] as const;
type State = (typeof STATES)[number];
export type SensorTile = { state: State; value: number | null; uncertainty: number | null };
type Frame = { readonly sample: number; readonly tiles: readonly SensorTile[] };
interface Timeline {
  frames: number;
  seed: number;
  mute: boolean;
  hues: readonly number[];
  timeline: readonly Frame[];
}

function record(value: unknown, keys: readonly string[], rule: string) {
  if (
    !isPlainObject(value) ||
    Reflect.ownKeys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    throw new Error(rule);
  return value;
}

function integer(value: unknown, low: number, high: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high)
    throw new Error("sensor_number");
  return value;
}

function rows(value: unknown, limit: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > limit)
    throw new Error("sensor_payload_bound");
  return value;
}

export function parseSensorTimeline(input: unknown): Timeline {
  const x = record(
    input,
    ["version", "evidenceClass", "clock", "seed", "mute", "hues", "reports", "timeline"],
    "sensor_fields",
  );
  const clock = record(x["clock"], ["rate", "fps", "frames"], "sensor_clock");
  const fps = rows(clock["fps"], 2);
  if (
    x["version"] !== 1 ||
    x["evidenceClass"] !== "synthetic" ||
    typeof x["mute"] !== "boolean" ||
    clock["rate"] !== 48_000 ||
    fps[0] !== 30_000 ||
    fps[1] !== 1001
  )
    throw new Error("sensor_clock_or_source");
  const frames = integer(clock["frames"], 10, 180);
  const hues = rows(x["hues"], 8).map((hue) => integer(hue, 0, 359));
  if (
    frames % 5 ||
    rows(x["reports"], 8).length !== hues.length ||
    rows(x["timeline"], frames).length !== frames
  )
    throw new Error("sensor_lattice");
  const timeline = rows(x["timeline"], frames).map((row, i) => {
    const frame = record(row, ["sample", "tiles"], "sensor_frame");
    const sample = integer(frame["sample"], 0, 300_000);
    if (sample !== boundary(i) || rows(frame["tiles"], 8).length !== hues.length)
      throw new Error("sensor_frame_lattice");
    const tiles = rows(frame["tiles"], 8).map((value): SensorTile => {
      const row = record(value, ["value", "state", "uncertainty"], "sensor_tile");
      const state = STATES.find((s) => s === row["state"]);
      if (state === undefined) throw new Error("sensor_state");
      const visible = state === "defined" || state === "estimated" || state === "clipped";
      if (!visible && (row["value"] !== null || row["uncertainty"] !== null))
        throw new Error("sensor_missing_has_value");
      return {
        state,
        value: visible ? integer(row["value"], 0, 1000) : null,
        uncertainty: row["uncertainty"] === null ? null : integer(row["uncertainty"], 0, 1000),
      };
    });
    return { sample, tiles };
  });
  return { frames, seed: integer(x["seed"], 0, 0x7fffffff), mute: x["mute"], hues, timeline };
}

const clockScore = parseScore({
  version: 1,
  evidenceClass: "synthetic",
  sampleRate: 48000,
  fps: [30000, 1001],
  frames: 48000,
  seed: 1,
  mute: true,
  visual: [],
  initial: { frequency: 120, gain: 0, pan: 0, feedback: 0, light: 0 },
  cues: [],
  editBoundaries: [],
}).score;
export const boundary = (frame: number) => sampleForFrame(frame, clockScore);
const PARAMS = ["frequency", "gain", "pan"] as const;
const TRACK_GAIN = 74;
const TRACK_PAN = [-640, -450, -270, -90, 90, 270, 450, 640] as const;

export function makeSensorSound(plan: Timeline) {
  const samples = boundary(plan.frames);
  const graph = ["art-audio/graph-v1", `clock 48000 ${samples} stereo ${plan.seed}`];
  const control = (layer: number, value: number | null) => ({
    frequency: 95 + layer * 29 + Math.round((value ?? 0) * 0.08) * 3,
    gain: value === null || plan.mute ? 0 : TRACK_GAIN,
    pan: TRACK_PAN[layer] ?? 0,
  });
  const before = plan.hues.map((_, layer) => control(layer, null));
  for (const [layer, initial] of before.entries()) {
    graph.push(
      `voice ${layer} 0 ${samples} 32 48 ${initial.frequency} 0 ${initial.pan / 1000} 0 wavetable 1:0.73 2:0.17 3:0.10`,
    );
  }
  const cueSheet: {
    layer: number;
    sample: number;
    control: string;
    value: number;
    rampSamples: number;
  }[] = [];
  const profileCues: Cue[] = [];
  let previousLight = 0;
  const gap = Array.from({ length: plan.hues.length }, () => true);
  const gapStarts: { layer: number; sample: number }[] = [];
  for (const frame of plan.timeline) {
    const at = frame.sample;
    for (const [layer, tile] of frame.tiles.entries()) {
      const next = control(layer, tile.value);
      const prior = before[layer];
      if (!prior) throw new Error("sensor_layer_missing");
      for (const key of PARAMS) {
        if (next[key] === prior[key]) continue;
        const rampSamples = key === "gain" && next.gain === 0 ? 0 : 32;
        const value = next[key];
        graph.push(
          `cue ${at} ${layer} ${key} ${key === "frequency" ? value : value / 1000} ${rampSamples}`,
        );
        cueSheet.push({ layer, sample: at, control: key, value, rampSamples });
        if (layer === 0) profileCues.push({ sample: at, control: key, value, rampSamples });
      }
      before[layer] = next;
      if (tile.value === null && gap[layer] === false) gapStarts.push({ layer, sample: at });
      gap[layer] = tile.value === null;
      if (layer !== 0) continue;
      const light = tile.value === null ? 0 : Math.round(tile.value * 0.8);
      if (light !== previousLight) {
        profileCues.push({ sample: at, control: "light", value: light, rampSamples: 0 });
        previousLight = light;
      }
    }
  }
  if (cueSheet.length > 1024) throw new Error("sensor_native_cue_budget");
  const score: Score = parseScore({
    ...clockScore,
    seed: plan.seed,
    mute: plan.mute,
    frames: samples,
    visual: ["gratings", "envelope-light"],
    initial: { ...clockScore.initial, frequency: control(0, null).frequency, pan: TRACK_PAN[0] },
    cues: profileCues,
    editBoundaries: [0, boundary(Math.floor(plan.frames / 2))],
  }).score;
  return { graph: graph.join("\n") + "\n", clock: score, cueSheet, gapStarts };
}

type Colour = readonly [number, number, number];
type Rect = readonly [number, number, number, number, Colour];

export function sensorRects(plan: Timeline, frame: Frame): Rect[] {
  const scene: Rect[] = [[0, 0, ...SENSOR_SIZE, [12, 19, 28]]];
  for (const [layer, tile] of frame.tiles.entries()) {
    const x = (layer % 4) * CELL[0];
    const y = Math.floor(layer / 4) * CELL[1];
    const hue = plan.hues[layer];
    if (hue === undefined) throw new Error("sensor_layer_missing");
    scene.push([x + 3, y + 3, 90, 102, [23, 35, 44]]);
    if (tile.value === null) {
      for (let k = 0; k < 5; k++) scene.push([x + 20 + k * 12, y + 53, 6, 2, [93, 110, 125]]);
      continue;
    }
    const magnitude = tile.value / 1000;
    const uncertainty = (tile.uncertainty ?? 1000) / 1000;
    const fixed = structuredDigest("sensor-art/v1/tile", { layer, hue });
    const colours = fieldColour(
      studyPalette("cyclic", hue, 0.13),
      [{ phase: magnitude * 0.55 + (frame.sample % 48_000) / 48_000, magnitude, uncertainty }],
      "srgb",
      { geometry: fixed, inputs: fixed },
      true,
    );
    const paint = colours.samples[0]?.color?.bytes;
    if (!paint) throw new Error("sensor_pigment");
    const [r = 0, g = 0, b = 0] = paint;
    const size = 9 + Math.round(54 * magnitude);
    const offset = Math.round(
      Math.sin((frame.sample * Math.PI) / 24000 + layer) * (4 + 8 * magnitude),
    );
    scene.push([
      x + 48 - Math.floor(size / 2) + offset,
      y + 56 - Math.floor(size / 2),
      size,
      size,
      [r, g, b],
    ]);
    const count = 4 + Math.round(magnitude * 9);
    for (let i = 0; i < count; i++) {
      const jitter = (plan.seed + layer * 277 + i * 31 + Math.floor(frame.sample / 1000) * 7) % 79;
      const a = x + 8 + jitter,
        vertical = y + 12 + ((i * 13 + jitter * 3) % 83);
      scene.push([a, vertical, 2, 2, [Math.round(r * 0.73), Math.round(g * 0.73), b]]);
    }
    if (colours.samples[0]?.overlay === "hatch" || tile.state === "clipped")
      for (let i = 0; i < 10; i++) scene.push([x + 10 + i * 8, y + 93, 4, 1, [209, 211, 190]]);
  }
  return scene;
}

export function raster(rects: readonly Rect[]) {
  const [width, height] = SENSOR_SIZE;
  const bytes = new Uint8Array(width * height * 3);
  for (const [x, y, w, h, color] of rects) {
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) bytes.set(color, (j * width + i) * 3);
  }
  return bytes;
}

export function sensorProof(rects: readonly Rect[]) {
  const rgb = raster(rects);
  const rgba = new Uint8Array(SENSOR_SIZE[0] * SENSOR_SIZE[1] * 4);
  for (let i = 0; i < rgb.length / 3; i++)
    rgba.set([rgb[3 * i] ?? 0, rgb[3 * i + 1] ?? 0, rgb[3 * i + 2] ?? 0, 255], i * 4);
  const [width, height] = SENSOR_SIZE;
  return {
    png: encodePng({ width, height, rgba }),
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${rects
      .map(
        ([x, y, w, h, [r, g, b]]) =>
          `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgb(${r},${g},${b})"/>`,
      )
      .join("")}</svg>\n`,
  };
}
