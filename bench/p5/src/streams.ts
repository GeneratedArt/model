/**
 * Independent statements of the random streams a p5 work can use. They are written from
 * the published recurrences and are compared with the real libraries in the tests.
 */
import { gaFirst8 } from "@generatedart/artwork-manifest";

export function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The stream behind `$ga.rand()` for a token hash. */
export const tokenStream = (hash: string) => mulberry32(gaFirst8(hash));

/** p5's `random()` after `randomSeed(seed)`: a linear congruential generator mod 2^32. */
export function p5Random(seed: number): () => number {
  let z = seed >>> 0;
  return () => {
    // BigInt keeps the product exact; it can exceed 2^52.
    z = Number((1664525n * BigInt(z) + 1013904223n) % 4294967296n);
    return z / 2 ** 32;
  };
}

/** p5's `noise(x)` after `noiseSeed(seed)`: four octaves over a table of 4,096 values. */
export function p5Noise(seed: number): (x: number) => number {
  const next = p5Random(seed);
  const table = Float64Array.from({ length: 4096 }, next);
  const at = (i: number) => table[i & 4095] ?? 0;
  return (x) => {
    let sum = 0;
    for (let octave = 0; octave < 4; octave++) {
      const u = Math.abs(x) * 2 ** octave;
      const cell = Math.floor(u);
      const ease = (1 - Math.cos((u - cell) * Math.PI)) / 2;
      sum += (at(cell) * (1 - ease) + at(cell + 1) * ease) / 2 ** (octave + 1);
    }
    return sum;
  };
}
