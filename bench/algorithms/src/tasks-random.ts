import {
  chaosGame,
  gaussian,
  gradientNoise,
  latticeGradient,
  mulberry32,
  poissonDisk,
} from "./library/index.ts";
import { gradientNoiseValue, mulberry32Outputs } from "./independent.ts";
import type { AffineMap, Random, Vec2 } from "./library/index.ts";
import { defineTask } from "./task.ts";
import { vectors } from "./vectors.ts";

const take = (random: Random, count: number) => Array.from({ length: count }, random);
const summary = (values: number[]) => values.map((v) => v.toPrecision(12)).join(" ");

const prng = defineTask<(seed: number) => Random>({
  id: "seeded-prng",
  title: "Mulberry32 generator",
  contract:
    "(seed: number) => () => number. Returns an independent Mulberry32 stream on [0, 1) seeded with the unsigned 32-bit value of seed.",
  reference: mulberry32,
  oracle(make, c, seeds) {
    for (const { seed, values } of vectors.mulberry32) {
      c.equal(
        "reference-vector",
        take(make(seed), 8).map((v) => v * 2 ** 32),
        values,
      );
    }
    c.equal("seed-is-32-bit", take(make(-1), 4), take(make(0xffffffff), 4));
    // A long stream for one seed, so that a generator which runs dry later is seen.
    const longest = seeds[0] ?? 0;
    c.equal(
      "long-streams-stay-exact",
      take(make(longest), 20_000).map((v) => v * 2 ** 32),
      mulberry32Outputs(longest, 20_000),
    );
    const tally = new Array<number>(16).fill(0);
    for (const seed of seeds) {
      const [a, b] = [make(seed), make(seed)];
      const first = take(a, 256);
      c.equal("same-seed-same-stream", take(b, 256), first);
      c.equal(
        "matches-exact-arithmetic",
        first.map((v) => v * 2 ** 32),
        mulberry32Outputs(seed, 256),
      );
      for (const v of first) {
        c.ok("range", v >= 0 && v < 1, () => String(v));
        const bin = Math.floor(v * 16);
        tally[bin] = (tally[bin] ?? 0) + 1;
      }
    }
    const expected = (seeds.length * 256) / 16;
    const chi2 = tally.reduce((s, n) => s + (n - expected) ** 2 / expected, 0);
    // 15 degrees of freedom. A sound generator exceeds 50 about once in 100,000 seed sets.
    c.ok("roughly-uniform", chi2 < 50, () => `chi-squared ${chi2.toFixed(1)}`);
  },
  sample: (make, seed) => summary(take(make(seed), 8)),
  defects: {
    "signed-output": (seed) => {
      const r = mulberry32(seed);
      return () => ((r() * 2 ** 32) | 0) / 2 ** 32;
    },
    "shared-state": (() => {
      let shared: Random | null = null;
      return (seed: number) => (shared ??= mulberry32(seed));
    })(),
    "ignores-seed": () => mulberry32(1),
    // Right for the seeds that have published vectors, and another sound generator otherwise.
    "fitted-to-the-vectors": (seed) => {
      if (seed < 0 || vectors.mulberry32.some((v) => v.seed === seed)) return mulberry32(seed);
      const other = mulberry32(seed ^ 0x5bd1e995);
      return seed === 0xffffffff ? mulberry32(seed) : other;
    },
    "runs-dry-after-300-draws": (seed) => {
      const r = mulberry32(seed);
      let drawn = 0;
      return () => (drawn++ < 300 ? r() : 0.5);
    },
    "low-bits-only": (seed) => {
      const r = mulberry32(seed);
      return () => r() / 2;
    },
  },
});

const normal = defineTask<(random: Random) => Random>({
  id: "normal-variates",
  title: "Gaussian samples from uniform ones",
  contract:
    "(random: () => number) => () => number. Turns a uniform source on [0, 1) into independent standard normal samples. The source may return exactly 0.",
  reference: gaussian,
  oracle(make, c, seeds) {
    // The extreme value comes a few times and then stops, so methods that retry can finish.
    const after = (extreme: number, times: number): Random => {
      const random = mulberry32(5);
      let left = times;
      return () => (left-- > 0 ? extreme : random());
    };
    for (const times of [1, 2, 3, 4]) {
      const finite = (extreme: number) =>
        take(make(after(extreme, times)), 8).every(Number.isFinite);
      c.ok("finite-when-uniform-is-zero", finite(0));
      c.ok("finite-near-one", finite(1 - 2 ** -32));
    }
    const runs = seeds.map((seed) => take(make(mulberry32(seed)), 1000));
    for (const run of runs) {
      // Two equal samples in a thousand happen by chance about once in 8,000 runs.
      c.ok("samples-do-not-repeat", new Set(run).size >= run.length - 2);
    }
    for (const lag of [1, 2, 3, 4]) {
      let [sum, squares, pairs] = [0, 0, 0];
      for (const run of runs) {
        run.slice(lag).forEach((v, i) => {
          const u = run[i] ?? NaN;
          sum += u * v;
          squares += (u * u - 1) * (v * v - 1);
          pairs++;
        });
      }
      // Five standard errors, which are 1 and 2 for independent normal samples.
      c.near("neighbours-are-independent", sum / pairs, 0, 5 / Math.sqrt(pairs));
      c.near("neighbours-are-independent", squares / pairs, 0, 10 / Math.sqrt(pairs));
    }
    const all = runs.flat().sort((a, b) => a - b);
    const n = all.length;
    const mean = all.reduce((a, b) => a + b, 0) / n;
    const variance = all.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
    // Five standard errors.
    c.near("mean", mean, 0, 5 / Math.sqrt(n));
    c.near("variance", variance, 1, 5 * Math.sqrt(2 / n));
    for (const [z, probability] of vectors.normalCdf) {
      const below = all.findIndex((v) => v > z);
      // The Kolmogorov bound at about one in ten million.
      c.near("distribution", (below < 0 ? n : below) / n, probability, 2.9 / Math.sqrt(n));
    }
  },
  sample: (make, seed) => summary(take(make(mulberry32(seed)), 8)),
  defects: {
    "log-of-zero": (r) => () => Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r()),
    "missing-factor": (r) => () => Math.sqrt(-Math.log(1 - r())) * Math.cos(2 * Math.PI * r()),
    "uniform-lookalike": (r) => () => (r() - 0.5) * Math.sqrt(12),
    constant: () => () => 0,
    "repeats-blocks-of-eight": (r) => {
      const next = gaussian(r);
      let [block, at] = [[] as number[], 0];
      return () => {
        if (at % 16 === 0) block = take(next, 8);
        return block[at++ % 8] ?? NaN;
      };
    },
    "every-sample-twice": (r) => {
      const next = gaussian(r);
      let again: number | null = null;
      return () => {
        const value = again ?? next();
        again = again === null ? value : null;
        return value;
      };
    },
  },
});

const noise = defineTask<(seed: number) => (x: number, y: number) => number>({
  id: "gradient-noise",
  title: "Two-dimensional gradient noise",
  contract:
    "(seed) => (x, y) => number. Perlin-style noise with the quintic fade 6t⁵−15t⁴+10t³. Lattice gradients follow docs/methods.md. Defined for negative coordinates. RangeError when a coordinate is not finite.",
  reference: gradientNoise,
  oracle(make, c, seeds) {
    for (const v of vectors.gradientNoise) {
      c.near("reference-vector", make(v.seed)(v.x, v.y), v.value, 1e-9);
    }
    for (const seed of seeds) {
      const [f, g] = [make(seed), make(seed)];
      const random = mulberry32(seed);
      for (let k = 0; k < 40; k++) {
        const x = random() * 40 - 20;
        const y = random() * 40 - 20;
        const i = Math.round(x);
        c.near("matches-exact-arithmetic", f(x, y), gradientNoiseValue(seed, x, y), 1e-9);
        const [far, off] = [x * 1000, y * 1000];
        c.near("matches-exact-arithmetic", f(far, off), gradientNoiseValue(seed, far, off), 1e-9);
        c.ok("same-seed-same-field", f(x, y) === g(x, y));
        c.ok("bounded", Math.abs(f(x, y)) <= 1 + 1e-12, () => String(f(x, y)));
        c.near("zero-on-lattice", f(i, Math.round(y)), 0, 1e-12);
        const h = 1e-6;
        c.near("continuous-across-cells", f(i - h, y), f(i + h, y), 1e-4);
        const slope = (from: number) => (f(from + h, y) - f(from, y)) / h;
        c.near("smooth-across-cells", slope(i - h), slope(i), 1e-3);
      }
    }
    for (const bad of [NaN, Infinity, -Infinity]) {
      c.rejects("rejects-non-finite", () => make(1)(bad, 0));
      c.rejects("rejects-non-finite", () => make(1)(0, bad));
    }
  },
  sample: (make, seed) => {
    const f = make(seed);
    return summary(Array.from({ length: 16 }, (_, k) => f(k * 0.37 + 0.1, k * 0.61 + 0.2)));
  },
  defects: {
    "truncates-negatives": (seed) => (x, y) =>
      gradientNoise(seed)(x < 0 ? x + 2 * (Math.trunc(x) - x) : x, y),
    "accepts-non-finite-y": (seed) => (x, y) => gradientNoise(seed)(x, Number.isFinite(y) ? y : 0),
    "linear-fade": (seed) => (x, y) => {
      const [ix, iy] = [Math.floor(x), Math.floor(y)];
      const [u, v] = [x - ix, y - iy];
      let sum = 0;
      for (const a of [0, 1]) {
        for (const b of [0, 1]) {
          const [gx, gy] = latticeGradient(seed, ix + a, iy + b);
          sum += (a ? u : 1 - u) * (b ? v : 1 - v) * (gx * (u - a) + gy * (v - b));
        }
      }
      return sum;
    },
    "ignores-seed": () => gradientNoise(1),
    // The same noise with another seed, except where a published vector would show it.
    "fitted-to-the-vectors": (seed) =>
      gradientNoise(vectors.gradientNoise.some((v) => v.seed === seed) ? seed : seed ^ 1),
    "repeats-after-4096-cells": (seed) => (x, y) =>
      gradientNoise(seed)(x - 4096 * Math.floor(x / 4096), y),
    constant: () => () => 0,
  },
});

const poisson = defineTask<(w: number, h: number, r: number, random: Random) => Vec2[]>({
  id: "poisson-disk",
  title: "Poisson-disk sampling",
  contract:
    "(width, height, radius, random) => [x, y][]. Points in [0, width) × [0, height), no two closer than radius, dense enough that nearly every location is within 2·radius. RangeError when radius is not positive.",
  reference: (w, h, r, random) => poissonDisk(w, h, r, random),
  oracle(run, c, seeds) {
    const [w, h, r] = [60, 40, 4];
    for (const seed of seeds) {
      const points = run(w, h, r, mulberry32(seed));
      c.equal("same-seed-same-points", run(w, h, r, mulberry32(seed)), points);
      c.ok(
        "inside",
        points.every(([x, y]) => x >= 0 && y >= 0 && x < w && y < h),
      );
      points.forEach(([x, y], i) => {
        for (const [u, v] of points.slice(0, i)) {
          const d = Math.hypot(x - u, y - v);
          c.ok("minimum-distance", d >= r, () => `seed ${seed}: ${d}`);
        }
      });
      const probe = mulberry32(~seed);
      let covered = 0;
      for (let k = 0; k < 500; k++) {
        const [px, py] = [probe() * w, probe() * h];
        if (points.some(([x, y]) => Math.hypot(x - px, y - py) <= 2 * r)) covered++;
      }
      c.ok("covers-the-area", covered >= 498, () => `seed ${seed}: ${covered} of 500 probes`);
    }
    c.equal("one-point-when-radius-exceeds-area", run(1, 1, 5, mulberry32(3)).length, 1);
    for (const bad of [0, -1, NaN])
      c.rejects("rejects-bad-radius", () => run(10, 10, bad, mulberry32(1)));
  },
  sample: (run, seed) => summary(run(20, 20, 5, mulberry32(seed)).flat()),
  defects: {
    "uniform-scatter": (w, h, r, random) => {
      if (!(r > 0)) throw new RangeError("radius");
      return Array.from({ length: r > w ? 1 : 60 }, (): Vec2 => [random() * w, random() * h]);
    },
    "stops-early": (w, h, r, random) =>
      poissonDisk(w, h, r, random).slice(0, Math.max(1, r > w ? 1 : 20)),
    "radius-too-small": (w, h, r, random) => poissonDisk(w, h, r * 0.9, random),
    "ignores-random": (w, h, r) => poissonDisk(w, h, r, mulberry32(7)),
  },
});

/** Right-angled Sierpinski gasket: exactly the points whose binary x and y share no digit. */
const GASKET: AffineMap[] = [
  [0.5, 0, 0, 0.5, 0, 0],
  [0.5, 0, 0, 0.5, 0.5, 0],
  [0.5, 0, 0, 0.5, 0, 0.5],
];
/**
 * Compares 30 binary digits. Rounding a long run of ones upwards can carry into them, so a
 * neighbour far closer than the last digit compared counts too.
 */
const onGasket = (x: number, y: number) => {
  const digits = (v: number) => [0, -(2 ** -45)].map((e) => Math.floor((v + e) * 2 ** 30));
  return digits(x).some((u) => u >= 0 && digits(y).some((v) => v >= 0 && (u & v) === 0));
};
/** No two entries agree and no fixed point is the origin, so mixed-up entries show. */
const FIRST: AffineMap = [0.5, 0.1, -0.2, 0.3, 1, 2];
const SKEW: AffineMap[] = [FIRST, [0.2, -0.3, 0.4, 0.6, -1, 0.5]];
const apply = ([a, b, c, d, e, f]: AffineMap, [x, y]: Vec2): Vec2 => [
  a * x + b * y + e,
  c * x + d * y + f,
];
/** Every map is a rotation by 90° with scale 1/2, so swapping b and c is visible. */
const TURN: AffineMap[] = [
  [0, -0.5, 0.5, 0, 0, 0],
  [0, -0.5, 0.5, 0, 1, 0],
];

const ifs = defineTask<
  (maps: AffineMap[], weights: number[], random: Random, count: number) => Vec2[]
>({
  id: "iterated-function-system",
  title: "Chaos game",
  contract:
    "(maps, weights, random, count) => [x, y][]. Map [a, b, c, d, e, f] sends (x, y) to (ax+by+e, cx+dy+f). Starts at the first map's fixed point and records the point after each random map, chosen in proportion to weight. Every output lies on the attractor.",
  reference: chaosGame,
  oracle(run, c, seeds) {
    const weights = [1, 2, 5];
    for (const seed of seeds) {
      const points = run(GASKET, weights, mulberry32(seed), 2000);
      c.equal("same-seed-same-points", run(GASKET, weights, mulberry32(seed), 2000), points);
      c.equal("count", points.length, 2000);
      const hits = [0, 0, 0];
      for (const [x, y] of points) {
        c.ok(
          "on-attractor",
          x >= 0 && y >= 0 && x <= 1 && y <= 1 && onGasket(x, y),
          () => `(${x}, ${y})`,
        );
        const map = x >= 0.5 ? 1 : y >= 0.5 ? 2 : 0;
        hits[map] = (hits[map] ?? 0) + 1;
      }
      weights.forEach((w, k) => {
        const p = w / 8;
        c.near("map-frequencies", (hits[k] ?? 0) / 2000, p, 6 * Math.sqrt((p * (1 - p)) / 2000));
      });
      let [px, py] = [0, 0];
      for (const [x, y] of run(TURN, [1, 1], mulberry32(seed), 50)) {
        // Each step must be one of the two maps applied to the step before.
        const ok = [0, 1].some((e) => Math.hypot(x - (e - 0.5 * py), y - 0.5 * px) < 1e-12);
        c.ok("applies-the-matrix", ok, () => `(${px}, ${py}) to (${x}, ${y})`);
        [px, py] = [x, y];
      }
    }
    // Repeating a contraction leads to its fixed point, without solving for it.
    let start: Vec2 = [0, 0];
    for (let i = 0; i < 200; i++) start = apply(FIRST, start);
    for (const seed of seeds) {
      let from = start;
      for (const [i, p] of run(SKEW, [1, 1], mulberry32(seed), 20).entries()) {
        const before = from;
        const ok = SKEW.some((m) => {
          const [x, y] = apply(m, before);
          return Math.hypot(p[0] - x, p[1] - y) < 1e-9;
        });
        c.ok(i === 0 ? "starts-at-the-fixed-point" : "applies-the-matrix", ok, () => p.join());
        from = p;
      }
    }
    c.equal(
      "zero-weight-map-is-never-used",
      run(GASKET, [1, 0, 0], () => 0.999, 3),
      [
        [0, 0],
        [0, 0],
        [0, 0],
      ],
    );
    c.rejects("rejects-mismatched-weights", () => run(GASKET, [1], mulberry32(1), 1));
    c.rejects("rejects-zero-total-weight", () => run(GASKET, [0, 0, 0], mulberry32(1), 1));
  },
  sample: (run, seed) => summary(run(GASKET, [1, 1, 1], mulberry32(seed), 40).flat()),
  defects: {
    "transposed-matrix": (maps, w, r, n) =>
      chaosGame(
        maps.map(([a, b, c, d, e, f]) => [a, c, b, d, e, f]),
        w,
        r,
        n,
      ),
    "ignores-weights": (maps, w, r, n) =>
      chaosGame(
        maps,
        w.map((x) => (w.reduce((a, b) => a + b, 0) > 0 && x > 0 ? 1 : 0)),
        r,
        n,
      ),
    "starts-off-attractor": (maps, w, r, n) =>
      chaosGame(maps, w, r, n).map(([x, y], i) => [x + 0.3 / 2 ** i, y + 0.3 / 2 ** i]),
    "swaps-a-and-d": (maps, w, r, n) =>
      chaosGame(
        maps.map(([a, b, c, d, e, f]) => [d, b, c, a, e, f]),
        w,
        r,
        n,
      ),
    "starts-at-the-origin": (maps, w, r, n) => {
      const total = w.reduce((a, b) => a + b, 0);
      if (w.length !== maps.length || !(total > 0)) throw new RangeError("weights");
      let p: Vec2 = [0, 0];
      return Array.from({ length: n }, () => {
        let pick = r() * total;
        const k = w.findIndex((v) => v > 0 && (pick -= v) < 0);
        return (p = apply(maps[k] ?? FIRST, p));
      });
    },
    "ignores-random": (maps, w, _r, n) => chaosGame(maps, w, mulberry32(9), n),
  },
});

export const randomTasks = [prng, normal, noise, poisson, ifs];
