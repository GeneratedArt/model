import { shuffle, xoshiro128ss } from "./random.ts";

const smooth = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const DIAGONAL = Math.SQRT1_2;
const GRADIENTS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [DIAGONAL, DIAGONAL],
  [-DIAGONAL, DIAGONAL],
  [DIAGONAL, -DIAGONAL],
  [-DIAGONAL, -DIAGONAL],
];
export type Field = (x: number, y: number) => number;

/** Gradient noise in two dimensions with a seeded permutation. */
export function gradientNoise(seed: number, fade = smooth): Field {
  const next = xoshiro128ss([seed, 1, 2, 3]);
  const table = shuffle(
    Array.from({ length: 256 }, (_, i) => i),
    (n) => next() % n,
  );
  const at = (i: number): number => table[i & 255] ?? 0;
  const dot = (ix: number, iy: number, x: number, y: number): number => {
    const g = GRADIENTS[at(at(ix) + iy) % 8] ?? [1, 0];
    return g[0] * x + g[1] * y;
  };
  return (x, y) => {
    const [ix, iy] = [Math.floor(x), Math.floor(y)];
    const [fx, fy] = [x - ix, y - iy];
    return lerp(
      lerp(dot(ix, iy, fx, fy), dot(ix + 1, iy, fx - 1, fy), fade(fx)),
      lerp(dot(ix, iy + 1, fx, fy - 1), dot(ix + 1, iy + 1, fx - 1, fy - 1), fade(fx)),
      fade(fy),
    );
  };
}

/** Sums `octaves` copies of a field, each finer by `lacunarity` and weaker by `gain`. */
export function fbm(field: Field, octaves: number, lacunarity = 2, gain = 0.5): Field {
  return (x, y) => {
    let sum = 0;
    let amplitude = 1;
    let frequency = 1;
    for (let i = 0; i < octaves; i += 1) {
      sum += amplitude * field(x * frequency, y * frequency);
      amplitude *= gain;
      frequency *= lacunarity;
    }
    return sum;
  };
}

export type CellPoint = (ix: number, iy: number) => readonly [number, number];
/** Distance to the nearest feature point, with one point in each unit cell. */
export function cellular(point: CellPoint, reach = 2): Field {
  return (x, y) => {
    const [ix, iy] = [Math.floor(x), Math.floor(y)];
    let best = Infinity;
    for (let j = iy - reach; j <= iy + reach; j += 1) {
      for (let i = ix - reach; i <= ix + reach; i += 1) {
        const [px, py] = point(i, j);
        best = Math.min(best, Math.hypot(i + px - x, j + py - y));
      }
    }
    return best;
  };
}

/** Steps until |z| exceeds the bailout, or null if it never does within `limit`. */
export function escapeTime(cx: number, cy: number, limit: number, bailout = 2): number | null {
  let [x, y] = [0, 0];
  for (let n = 1; n <= limit; n += 1) {
    [x, y] = [x * x - y * y + cx, 2 * x * y + cy];
    if (x * x + y * y > bailout * bailout) return n;
  }
  return null;
}

export type Point = readonly [number, number];
/** Moves halfway towards a randomly picked corner, again and again. */
export function chaosGame(
  corners: readonly Point[],
  count: number,
  pick: (n: number) => number,
): Point[] {
  const out: Point[] = [];
  let [x, y] = corners[0] ?? [0, 0];
  for (let i = 0; i < count; i += 1) {
    const [cx, cy] = corners[pick(corners.length)] ?? [0, 0];
    [x, y] = [(x + cx) / 2, (y + cy) / 2];
    out.push([x, y]);
  }
  return out;
}
