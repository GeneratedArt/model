/**
 * The committed shaders restated on the CPU in double precision. This is both the
 * reference and the offline fallback, and its results are labelled "cpu-reference".
 */
export interface FieldSettings {
  width: number;
  height: number;
  seed: number;
  scale: number;
}
/** Color at a pixel center. `x` and `y` count up from the bottom left. */
export type PixelFunction = (x: number, y: number, s: FieldSettings) => number[];

const fract = (v: number) => v - Math.floor(v);
const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;

function corner(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 2246822519)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h >>> 8) / 2 ** 24;
}

function noise(px: number, py: number, seed: number): number {
  const [x, y] = [Math.floor(px), Math.floor(py)];
  const ease = (t: number) => t * t * (3 - 2 * t);
  const [u, v] = [ease(px - x), ease(py - y)];
  return mix(
    mix(corner(x, y, seed), corner(x + 1, y, seed), u),
    mix(corner(x, y + 1, seed), corner(x + 1, y + 1, seed), u),
    v,
  );
}

/** Nearest 16-bit float, ties to even. Covers the finite range and rounds past it to infinity. */
export function toHalf(value: number): number {
  const size = Math.abs(value);
  if (size === 0 || !Number.isFinite(value)) return value;
  // Below 2^-14 the spacing stops shrinking. Above, each power of two has 1,024 steps.
  const exponent = Math.max(-14, Math.floor(Math.log2(size)));
  const step = 2 ** (exponent - 10);
  const steps = size / step;
  let rounded = Math.floor(steps);
  const rest = steps - rounded;
  if (rest > 0.5 || (rest === 0.5 && rounded % 2 === 1)) rounded++;
  const result = rounded * step;
  return Math.sign(value) * (result >= 65520 ? Infinity : result);
}

const gray = (v: number) => [v, v, v, 1];

export const REFERENCE = {
  gradient: (x, y, s) => {
    const [u, v] = [(x + 0.5) / s.width, (y + 0.5) / s.height];
    return [u, v, u * v, 1];
  },
  "value-noise": (x, y, s) =>
    gray(noise(((x + 0.5) / s.width) * s.scale, ((y + 0.5) / s.height) * s.scale, s.seed)),
  "sine-hash": (x, y, s) =>
    gray(fract(Math.sin((x * 12.9898 + y * 78.233) * s.scale) * 43758.5453)),
  "half-precision": (x, _y, s) => {
    const at = Math.fround((x + 0.5) * Math.fround(s.scale));
    return [fract(at), fract(toHalf(at)), 0, 1];
  },
  fbm: (x, y, s) => {
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const at = s.scale * 2 ** i;
      sum += noise(((x + 0.5) / s.width) * at, ((y + 0.5) / s.height) * at, s.seed) / 2 ** (i + 1);
    }
    return gray(sum);
  },
} satisfies Record<string, PixelFunction>;

/**
 * How far correct single-precision arithmetic may be from the double-precision reference.
 * Noise positions are rounded twice, so their error grows with the scale: at most
 * 2 · 2^-24 · scale on each axis, times a slope of at most 1.5. That is below 4e-7 · scale for
 * both axes together. Each octave of fbm adds half of that again.
 * Above a scale of 10,000 single precision leaves too little detail to judge, so it refuses.
 * This assumes correctly rounded division. A GPU may divide less exactly.
 */
export function toleranceFor(shader: keyof typeof REFERENCE, s: FieldSettings): number {
  if (!(Math.abs(s.scale) <= 10_000)) throw new RangeError("scale is too large to compare");
  if (shader !== "value-noise" && shader !== "fbm") return 2e-6;
  return 1e-6 + 4e-7 * Math.abs(s.scale) * (shader === "fbm" ? 2 : 1);
}

/**
 * The sine hash in single precision, as a shader computes it, with a chosen `sin`. Comparing
 * two of these separates an inexact `sin` from ordinary rounding of its argument.
 */
export function sineHashSingle(
  s: FieldSettings,
  sin: (v: number) => number = Math.sin,
): Float64Array {
  const f = Math.fround;
  return Float64Array.from({ length: s.width * s.height }, (_, i) => {
    const at = f(
      f(f((i % s.width) * s.scale) * f(12.9898)) +
        f(f(Math.floor(i / s.width) * s.scale) * f(78.233)),
    );
    const v = f(f(sin(at)) * f(43758.5453));
    return f(v - Math.floor(v));
  });
}

/** RGBA values, bottom row first, as WebGL reads them. */
export function draw(field: PixelFunction, s: FieldSettings): Float64Array {
  const out = new Float64Array(s.width * s.height * 4);
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < s.width; x++) out.set(field(x, y, s), (y * s.width + x) * 4);
  }
  return out;
}

export interface Difference {
  largest: number;
  /** Share of values further apart than the tolerance. */
  beyond: number;
  nonFinite: number;
}

export function compare(
  seen: ArrayLike<number>,
  expected: ArrayLike<number>,
  tolerance: number,
): Difference {
  if (seen.length !== expected.length || seen.length === 0) {
    throw new RangeError("pictures must be the same size and not empty");
  }
  if (!Number.isFinite(tolerance) || tolerance < 0)
    throw new RangeError("invalid picture tolerance");
  let largest = 0;
  let beyond = 0;
  let nonFinite = 0;
  for (let i = 0; i < seen.length; i++) {
    const delta = Math.abs((seen[i] ?? NaN) - (expected[i] ?? NaN));
    if (!Number.isFinite(delta)) {
      nonFinite++;
      continue;
    }
    largest = Math.max(largest, delta);
    if (delta > tolerance) beyond++;
  }
  return { largest, beyond: beyond / seen.length, nonFinite };
}
