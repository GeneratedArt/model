/** xoshiro128**: four 32-bit words of state, not all zero. */
export function xoshiro128ss(seed: readonly [number, number, number, number]): () => number {
  let [a, b, c, d] = seed.map((w) => w >>> 0) as [number, number, number, number];
  if ((a | b | c | d) === 0) throw new RangeError("the all-zero state never changes");
  const rotl = (x: number, k: number): number => ((x << k) | (x >>> (32 - k))) >>> 0;
  return () => {
    const out = Math.imul(rotl(Math.imul(b, 5) >>> 0, 7), 9) >>> 0;
    const t = (b << 9) >>> 0;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= t;
    d = rotl(d >>> 0, 11);
    return out;
  };
}

/** `pick(n)` returns a whole number from 0 to n - 1. */
export function shuffle<T>(items: readonly T[], pick: (n: number) => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = pick(i + 1);
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}

export function radicalInverse(index: number, base: number): number {
  let value = 0;
  let scale = 1 / base;
  for (let n = index; n > 0; n = Math.floor(n / base)) {
    value += (n % base) * scale;
    scale /= base;
  }
  return value;
}

/** The generator behind `random()` in p5, restated from its behaviour. */
export function p5Random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}
