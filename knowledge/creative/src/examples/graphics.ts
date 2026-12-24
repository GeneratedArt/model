import { createHash } from "node:crypto";

export type Triple = readonly [number, number, number];
export type Rgba = readonly [number, number, number, number];
export type Quaternion = readonly [number, number, number, number];

/** sRGB component to linear light. Negative input is mirrored. */
export function srgbToLinear(c: number): number {
  const a = Math.abs(c);
  return Math.sign(c) * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4);
}
export function linearToSrgb(c: number): number {
  const a = Math.abs(c);
  return Math.sign(c) * (a <= 0.0031308 ? a * 12.92 : 1.055 * a ** (1 / 2.4) - 0.055);
}

const times = (m: readonly Triple[], [x, y, z]: Triple): Triple =>
  m.map((r) => r[0] * x + r[1] * y + r[2] * z) as unknown as Triple;

/** Oklab from linear-light sRGB. */
export function oklab(rgb: Triple): Triple {
  const lms = times(
    [
      [0.4122214708, 0.5363325363, 0.0514459929],
      [0.2119034982, 0.6806995451, 0.1073969566],
      [0.0883024619, 0.2817188376, 0.6299787005],
    ],
    rgb,
  ).map(Math.cbrt) as unknown as Triple;
  return times(
    [
      [0.2104542553, 0.793617785, -0.0040720468],
      [1.9779984951, -2.428592205, 0.4505937099],
      [0.0259040371, 0.7827717662, -0.808675766],
    ],
    lms,
  );
}

/** Source over destination. Colours are already multiplied by their alpha. */
export function sourceOver(s: Rgba, d: Rgba): Rgba {
  const k = 1 - s[3];
  return [s[0] + d[0] * k, s[1] + d[1] * k, s[2] + d[2] * k, s[3] + d[3] * k];
}

/** Constant-speed interpolation between unit quaternions (x, y, z, w), the short way round. */
export function slerp(a: Quaternion, b: Quaternion, t: number): Quaternion {
  let dot = a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
  const sign = dot < 0 ? -1 : 1;
  dot = Math.min(1, dot * sign);
  const angle = Math.acos(dot);
  const s = Math.sin(angle);
  const [p, q] = s < 1e-6 ? [1 - t, t] : [Math.sin((1 - t) * angle) / s, Math.sin(t * angle) / s];
  return a.map((x, i) => p * x + q * sign * (b[i] ?? 0)) as unknown as Quaternion;
}

/** Bitmap size and drawing scale for a canvas laid out at a CSS size. */
export function backingStore(
  cssWidth: number,
  cssHeight: number,
  ratio: number,
): { width: number; height: number; scaleX: number; scaleY: number } {
  const width = Math.max(1, Math.round(cssWidth * ratio));
  const height = Math.max(1, Math.round(cssHeight * ratio));
  return { width, height, scaleX: width / cssWidth, scaleY: height / cssHeight };
}

/** Depth after the perspective divide for a point `distance` in front of the camera. */
export function projectedDepth(
  distance: number,
  near: number,
  far: number,
  range: "minus-one-to-one" | "zero-to-one",
): number {
  const zero = (far * (distance - near)) / (distance * (far - near));
  return range === "zero-to-one" ? zero : 2 * zero - 1;
}

export type Wgsl = "f32" | "vec2f" | "vec3f" | "vec4f" | "mat3x3f" | "mat4x4f";
const LAYOUT: Readonly<Record<Wgsl, readonly [align: number, size: number]>> = {
  f32: [4, 4],
  vec2f: [8, 8],
  vec3f: [16, 12],
  vec4f: [16, 16],
  mat3x3f: [16, 48],
  mat4x4f: [16, 64],
};
/** Byte offset of each member of a WGSL struct, and its size. */
export function structLayout(members: readonly Wgsl[]): { offsets: number[]; size: number } {
  const up = (n: number, to: number): number => Math.ceil(n / to) * to;
  const offsets: number[] = [];
  let end = 0;
  let align = 1;
  for (const m of members) {
    const [a, size] = LAYOUT[m];
    const offset = up(end, a);
    offsets.push(offset);
    end = offset + size;
    align = Math.max(align, a);
  }
  return { offsets, size: up(end, align) };
}

/** Advances a state in fixed steps, one for each frame number, whatever the wall clock did. */
export function replay<S>(start: S, step: (state: S, frame: number) => S, frame: number): S {
  let state = start;
  for (let i = 0; i < frame; i += 1) state = step(state, i);
  return state;
}

/** One digest for a set of files. Names and lengths are included, so contents cannot run together. */
export function bundleDigest(files: Readonly<Record<string, Uint8Array>>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(files).sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )) {
    const body = files[name] ?? new Uint8Array();
    const digest = createHash("sha256").update(body).digest("hex");
    hash.update(`${JSON.stringify(name)} ${String(body.length)} ${digest}\n`);
  }
  return hash.digest("hex");
}
