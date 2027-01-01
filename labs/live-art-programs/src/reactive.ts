import { isPlainObject } from "../../../packages/contracts/src/index.ts";

export interface SignalPoint {
  readonly sample: number;
  readonly envelope: number;
  readonly bands: readonly number[];
}
export interface SignalTrack {
  readonly sampleRate: 44100 | 48000;
  readonly frames: number;
  readonly hopSamples: number;
  readonly points: readonly SignalPoint[];
}

function closed(value: unknown, fields: string[]) {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(value, field))
  )
    throw new Error("reactive_fields");
  return value;
}

function number(value: unknown, min: number, max: number, integer = true) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isSafeInteger(value))
  )
    throw new Error("reactive_range");
  return value;
}

function array(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length !== limit) throw new Error("reactive_array");
  return value;
}

export function parseTrack(input: unknown): SignalTrack {
  const x = closed(input, [
    "version",
    "evidenceClass",
    "sampleRate",
    "frames",
    "hopSamples",
    "windowSamples",
    "frequenciesHz",
    "points",
  ]);
  const rate = x["sampleRate"];
  if (
    x["version"] !== 1 ||
    x["evidenceClass"] !== "synthetic" ||
    (rate !== 44100 && rate !== 48000)
  )
    throw new Error("reactive_source_or_clock");
  const frames = number(x["frames"], 1, rate * 12);
  const hop = number(x["hopSamples"], 1, 8192);
  if (hop !== Math.floor(rate / 80) || x["windowSamples"] !== 1024)
    throw new Error("reactive_analysis_clock");
  const probes = array(x["frequenciesHz"], 4).map((value) => number(value, 1, rate / 2 - 1));
  if (probes.some((hz, index) => index > 0 && hz <= (probes[index - 1] ?? 0)))
    throw new Error("reactive_band_order");
  const count = Math.ceil(frames / hop);
  const points = array(x["points"], count).map((row, i) => {
    const p = closed(row, ["sample", "envelope", "bands"]);
    if (p["sample"] !== i * hop) throw new Error("reactive_sample_order");
    return {
      sample: i * hop,
      envelope: number(p["envelope"], 0, 1, false),
      bands: array(p["bands"], 4).map((v) => number(v, 0, 2, false)),
    };
  });
  return { sampleRate: rate, frames, hopSamples: hop, points };
}

export const TILE = [48, 32] as const;
const tau = 2 * Math.PI;
export interface Uniforms {
  readonly phase: number;
  readonly energy: number;
  readonly color: readonly [number, number, number];
}

export function controlsAt(track: SignalTrack, sample: number, still: boolean): Uniforms {
  number(sample, 0, track.frames - 1);
  const point = track.points[Math.floor(sample / track.hopSamples)];
  if (!point) throw new Error("missing_reactive_sample");
  const color = (i: number) => (still ? 0 : Math.min(1, 3 * (point.bands[i] ?? 0)));
  return {
    phase: still ? 0 : (sample % track.sampleRate) / track.sampleRate,
    energy: still ? 0 : Math.min(0.65, 3 * point.envelope),
    color: [color(0), color(1), color(2)],
  };
}

export function referencePixel(x: number, y: number, values: Uniforms) {
  const u = (x + 0.5) / TILE[0],
    v = (y + 0.5) / TILE[1];
  const field =
    (1 + Math.cos(tau * (3 * u + values.phase)) * Math.sin(tau * (4 * v - values.phase))) / 2;
  const lines = 1 - Math.abs(2 * field - 1);
  const heat = 0.18 + 0.33 * values.energy;
  return [
    0.07 + 0.24 * field * heat + 0.12 * values.color[1] * lines,
    0.12 + 0.34 * field * heat + 0.13 * values.color[0] * lines,
    0.17 + 0.22 * field * heat + 0.13 * values.color[2] * lines,
    1,
  ].map((value) => Math.round(value * 255));
}

export const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 tile;
uniform float phase;
uniform float energy;
uniform vec3 bands;
out vec4 color;
void main() {
  vec2 p = gl_FragCoord.xy / tile;
  const float tau = 6.28318530718;
  float field = (1.0 + cos(tau * (3.0*p.x + phase)) * sin(tau * (4.0*p.y - phase))) * 0.5;
  float lines = 1.0 - abs(2.0*field - 1.0);
  float heat = 0.18 + 0.33*energy;
  color = vec4(vec3(0.07,0.12,0.17) + vec3(0.24,0.34,0.22)*field*heat +
               vec3(0.12,0.13,0.13)*bands.yxz*lines, 1.0);
}`;

export function comparePixels(pixels: readonly number[], values: Uniforms) {
  if (
    pixels.length !== TILE[0] * TILE[1] * 4 ||
    !pixels.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
  )
    throw new Error("invalid_reactive_readback");
  let max = 0;
  for (let y = 0; y < TILE[1]; y++)
    for (let x = 0; x < TILE[0]; x++)
      referencePixel(x, y, values).forEach((value, i) => {
        max = Math.max(max, Math.abs(value - (pixels[4 * (y * TILE[0] + x) + i] ?? -255)));
      });
  return {
    status: max <= 2 ? "match" : "drift",
    maxByteError: max,
    tolerance: 2,
    pixels: TILE[0] * TILE[1],
  };
}
