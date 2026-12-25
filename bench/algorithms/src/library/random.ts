import { requireNumber } from "./util.ts";
import type { Random, Vec2 } from "./util.ts";

/** Mulberry32: a 32-bit counter with an avalanche mix. Uniform on [0, 1) in steps of 2^-32. */
export function mulberry32(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Box–Muller. `1 - u` keeps the logarithm finite, because `u` can be 0 but never 1. */
export function gaussian(random: Random): Random {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const value = spare;
      spare = null;
      return value;
    }
    const radius = Math.sqrt(-2 * Math.log(1 - random()));
    const angle = 2 * Math.PI * random();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
}

const GRADIENTS: readonly Vec2[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
];

/** Which gradient sits on a lattice point. The formula is part of the task contract. */
export function latticeGradient(seed: number, ix: number, iy: number): Vec2 {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + seed) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return GRADIENTS[(h ^ (h >>> 16)) & 7] ?? [0, 0];
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** Perlin-style gradient noise. Zero on the lattice, within [-1, 1], twice differentiable. */
export function gradientNoise(seed: number): (x: number, y: number) => number {
  return (x, y) => {
    requireNumber(x, "x", -(2 ** 31), 2 ** 31 - 2);
    requireNumber(y, "y", -(2 ** 31), 2 ** 31 - 2);
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const dx = x - ix;
    const dy = y - iy;
    const corner = (cx: number, cy: number) => {
      const [gx, gy] = latticeGradient(seed, ix + cx, iy + cy);
      return gx * (dx - cx) + gy * (dy - cy);
    };
    const u = fade(dx);
    return mix(mix(corner(0, 0), corner(1, 0), u), mix(corner(0, 1), corner(1, 1), u), fade(dy));
  };
}

/**
 * Bridson's Poisson-disk sampling. Work is bounded: a cell holds at most one point and
 * each point is tried `attempts` times.
 */
export function poissonDisk(
  width: number,
  height: number,
  radius: number,
  random: Random,
  attempts = 30,
): Vec2[] {
  requireNumber(width, "width", Number.MIN_VALUE);
  requireNumber(height, "height", Number.MIN_VALUE);
  requireNumber(radius, "radius", Number.MIN_VALUE);
  const cell = radius / Math.SQRT2;
  const columns = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  if (columns * rows > 1_000_000) throw new RangeError("radius is too small for this area");
  const grid = new Map<number, Vec2>();
  const points: Vec2[] = [];
  const active: Vec2[] = [];
  const add = (p: Vec2) => {
    grid.set(Math.floor(p[1] / cell) * columns + Math.floor(p[0] / cell), p);
    points.push(p);
    active.push(p);
  };
  const clear = ([x, y]: Vec2) => {
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    for (let j = Math.max(0, cy - 2); j <= Math.min(rows - 1, cy + 2); j++) {
      for (let i = Math.max(0, cx - 2); i <= Math.min(columns - 1, cx + 2); i++) {
        const other = grid.get(j * columns + i);
        if (other && Math.hypot(other[0] - x, other[1] - y) < radius) return false;
      }
    }
    return true;
  };
  add([random() * width, random() * height]);
  while (active.length > 0) {
    const index = Math.floor(random() * active.length);
    const from = active[index] ?? [0, 0];
    let placed = false;
    for (let k = 0; k < attempts && !placed; k++) {
      const angle = 2 * Math.PI * random();
      const distance = radius * Math.sqrt(1 + 3 * random());
      const p: Vec2 = [from[0] + distance * Math.cos(angle), from[1] + distance * Math.sin(angle)];
      if (p[0] >= 0 && p[1] >= 0 && p[0] < width && p[1] < height && clear(p)) {
        add(p);
        placed = true;
      }
    }
    if (!placed) active.splice(index, 1);
  }
  return points;
}
