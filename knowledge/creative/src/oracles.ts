/**
 * One check for each tested card. An oracle knows what must be true of any correct
 * implementation and does not call the example it judges. `broken` is a realistic mistake
 * that the oracle has to reject, which shows that the check can fail.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import * as fields from "./examples/fields.ts";
import * as geometry from "./examples/geometry.ts";
import * as graphics from "./examples/graphics.ts";
import * as random from "./examples/random.ts";
import * as systems from "./examples/systems.ts";

export interface Experiment {
  /** Where the implementation is, as `file#export` under `src/examples`. */
  readonly example: string;
  passes(): void;
  /** Must throw. */
  rejectsBroken(): void;
}
function experiment<T>(
  example: string,
  good: NoInfer<T>,
  broken: NoInfer<T>,
  oracle: (candidate: T) => void,
): Experiment {
  return {
    example,
    passes: () => {
      oracle(good);
    },
    rejectsBroken: () => {
      oracle(broken);
    },
  };
}

type Point = fields.Point;
const near = (a: number, b: number, tolerance: number, what: string): void => {
  assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${String(a)} is not ${String(b)}`);
};
const each = (
  a: readonly number[],
  b: readonly number[],
  tolerance: number,
  what: string,
): void => {
  assert.equal(a.length, b.length, what);
  a.forEach((x, i) => {
    near(x, b[i] ?? NaN, tolerance, what);
  });
};
/** Test inputs only. Its quality does not matter, only that it repeats. */
function inputs(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 48271) % 2147483647) / 2147483647;
}
const cloud = (n: number, seed: number): Point[] => {
  const r = inputs(seed);
  return Array.from({ length: n }, (): Point => [r(), r()]);
};
const turn = (o: Point, a: Point, b: Point): number =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const area = (p: readonly Point[]): number =>
  p.reduce((sum, a, i) => {
    const b = p[(i + 1) % p.length] ?? a;
    return sum + (a[0] * b[1] - b[0] * a[1]) / 2;
  }, 0);

const escape = experiment<typeof fields.escapeTime>(
  "fields.ts#escapeTime",
  fields.escapeTime,
  (x, y, n) => fields.escapeTime(x, y, n, 1),
  (f) => {
    // The main cardioid and the period-2 disc are known exactly and never escape.
    for (let k = 0; k < 64; k += 1) {
      const t = (k / 64) * 2 * Math.PI;
      const m = 0.98;
      const cardioid: Point = [
        (m * Math.cos(t)) / 2 - (m * m * Math.cos(2 * t)) / 4,
        (m * Math.sin(t)) / 2 - (m * m * Math.sin(2 * t)) / 4,
      ];
      const disc: Point = [-1 + (m / 4) * Math.cos(t), (m / 4) * Math.sin(t)];
      for (const [x, y] of [cardioid, disc]) assert.equal(f(x, y, 500), null);
    }
    assert.equal(f(-2, 0, 1000), null, "the tip of the set");
    // On the real axis every c above 1/4 escapes, more slowly the closer it is.
    assert.ok((f(0.26, 0, 1000) ?? 0) > (f(0.5, 0, 1000) ?? Infinity));
    assert.equal(f(1, 0, 10), 3, "0, 1, 2, 5");
    assert.equal(f(2.5, 0, 10), 1, "anything beyond 2 has escaped");
    assert.equal(f(0.3, 0.6, 1000), f(0.3, -0.6, 1000), "symmetry");
  },
);

const triangle: Point[] = [
  [0, 0],
  [1, 0],
  [0, 1],
];
const chaos = experiment<(count: number) => Point[]>(
  "fields.ts#chaosGame",
  (n) => {
    const r = inputs(7);
    return fields.chaosGame(triangle, n, (k) => Math.floor(r() * k));
  },
  (n) => {
    const r = inputs(7);
    return fields.chaosGame([...triangle, [1, 1]], n, (k) => Math.floor(r() * k));
  },
  (f) => {
    // For this triangle x and y never share a binary digit, so 3^k of the 4^k boxes are hit.
    const boxes = new Set<number>();
    for (const [x, y] of f(20_000).slice(40)) {
      const [i, j] = [Math.floor(x * 32), Math.floor(y * 32)];
      assert.equal(i & j, 0, "a point outside the attractor");
      boxes.add(i * 32 + j);
    }
    assert.equal(boxes.size, 3 ** 5);
  },
);

const gradient = experiment<(seed: number) => fields.Field>(
  "fields.ts#gradientNoise",
  (seed) => fields.gradientNoise(seed),
  (seed) => fields.gradientNoise(seed, (t) => t),
  (make) => {
    const f = make(5);
    const h = 1e-4;
    const points = cloud(400, 3).map(([x, y]): Point => [x * 40 - 20, y * 40 - 20]);
    for (const [x, y] of points) {
      near(f(Math.round(x), Math.round(y)), 0, 1e-12, "zero on the lattice");
      assert.ok(Math.abs(f(x, y)) <= Math.SQRT1_2 + 1e-9, "range in two dimensions");
      // Slopes on both sides of a cell border agree.
      const b = Math.round(x);
      const left = (f(b, y) - f(b - h, y)) / h;
      const right = (f(b + h, y) - f(b, y)) / h;
      near(left, right, 5e-3, "smooth across a border");
      const [d, by] = [1e-3, Math.round(y)];
      for (const side of [d, -d]) {
        const bend = (f(b + 2 * side, y) - 2 * f(b + side, y) + f(b, y)) / (d * d);
        near(bend, 0, 0.2, "no curvature on the border, so the second derivative is continuous");
      }
      const slope = [f(b + h, by) / h, f(b, by + h) / h];
      near(Math.hypot(...slope), 1, 1e-3, "the slope at a lattice point is its unit gradient");
      near(f(x + 256, y - 256), f(x, y), 1e-9, "period");
      assert.notEqual(f(x + 128, y), f(x, y), "no shorter period");
    }
    // The slope at a lattice point is its gradient. Count how often each direction occurs.
    const seen = new Map<number, number>();
    for (let i = 0; i < 1600; i += 1) {
      const [x, y] = [i % 40, Math.floor(i / 40)];
      const eighths = Math.atan2(f(x, y + h), f(x + h, y)) / (Math.PI / 4);
      near(eighths, Math.round(eighths), 1e-3, "a multiple of 45 degrees");
      const k = (Math.round(eighths) + 8) % 8;
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    assert.equal(seen.size, 8, "eight gradients");
    assert.ok(Math.min(...seen.values()) > 100, "each of them about equally often");
    assert.deepEqual(
      points.map(([x, y]) => f(x, y)),
      points.map(([x, y]) => make(5)(x, y)),
    );
    assert.notDeepEqual(
      points.map(([x, y]) => f(x, y)),
      points.map(([x, y]) => make(6)(x, y)),
    );
  },
);

const octaves = experiment<typeof fields.fbm>(
  "fields.ts#fbm",
  fields.fbm,
  (field, n, lacunarity) => fields.fbm(field, n, lacunarity),
  (f) => {
    // With a cosine as the base field the sum is a Weierstrass partial sum.
    const cosine: fields.Field = (x) => Math.cos(2 * Math.PI * x);
    for (const x of [0, 0.1, 0.37, 1.9]) {
      const want = Array.from({ length: 6 }, (_, k) => Math.cos(2 * Math.PI * 2 ** k * x) / 2 ** k);
      near(
        f(cosine, 6)(x, 0),
        want.reduce((a, b) => a + b, 0),
        1e-9,
        "partial sum",
      );
    }
    near(f(() => 1, 6)(0, 0), 2 - 2 ** -5, 1e-12, "largest possible amplitude");
    const ramp: fields.Field = (x, y) => x + 10 * y;
    near(f(ramp, 3, 3, 0.25)(1, 2), 21 * (1 + 3 / 4 + 9 / 16), 1e-12, "other settings");
  },
);

const worley = experiment<(point: fields.CellPoint) => fields.Field>(
  "fields.ts#cellular",
  (p) => fields.cellular(p),
  (p) => fields.cellular(p, 1),
  (make) => {
    const search =
      (point: fields.CellPoint): fields.Field =>
      (x, y) => {
        const all = [];
        for (let j = -6; j <= 6; j += 1) {
          for (let i = -6; i <= 6; i += 1) {
            const [px, py] = point(i, j);
            all.push(Math.sqrt((i + px - x) ** 2 + (j + py - y) ** 2));
          }
        }
        return Math.min(...all);
      };
    const scattered: fields.CellPoint = (i, j) => {
      const r = inputs((i + 50) * 101 + (j + 50) + 1);
      r();
      return [r(), r()];
    };
    // Legal points for which the nearest one is two cells away.
    const hard: fields.CellPoint = (i, j) => {
      if (i === -2 && j === 0) return [0.99, 0.05];
      return [i < 0 ? 0.01 : 0.99, j < 0 ? 0.01 : 0.99];
    };
    for (const point of [scattered, hard]) {
      for (const [x, y] of [...cloud(200, 9), [0.01, 0.05] as const]) {
        near(make(point)(x, y), search(point)(x, y), 1e-12, "nearest feature point");
      }
    }
  },
);

const elementary = experiment<typeof systems.elementaryStep>(
  "systems.ts#elementaryStep",
  systems.elementaryStep,
  (rule, row) => systems.elementaryStep(rule, [...row].reverse()).reverse(),
  (step) => {
    const width = 129;
    const seed = Array.from({ length: width }, (_, i) => Number(i === 64));
    // Rule 90 from one cell is Pascal's triangle modulo 2 (Lucas' theorem).
    let row = seed;
    for (let n = 0; n < 60; n += 1) {
      row.forEach((c, i) => {
        const k = (i - 64 + n) / 2;
        const odd = Number.isInteger(k) && k >= 0 && k <= n && (k & (n - k)) === 0;
        assert.equal(c, Number(odd));
      });
      row = step(90, row);
    }
    // Rule 2 only answers to a live right neighbour, so one cell walks left.
    assert.equal(step(2, seed).indexOf(1), 63, "left and right are not swapped");
    // Every neighbourhood of every rule, on a ring of three where all cells wrap.
    for (let rule = 0; rule < 256; rule += 1) {
      const digits = rule.toString(2).padStart(8, "0");
      for (const hood of ["000", "001", "010", "011", "100", "101", "110", "111"]) {
        const [l = 0, c = 0, right = 0] = Array.from(hood, Number);
        const want = Number(digits[7 - parseInt(hood, 2)]);
        assert.equal(step(rule, [l, c, right])[1], want, "centre");
        assert.equal(step(rule, [c, right, l])[0], want, "wraps on the left");
        assert.equal(step(rule, [right, l, c])[2], want, "wraps on the right");
      }
    }
  },
);

const life = experiment<typeof systems.lifeStep>(
  "systems.ts#lifeStep",
  systems.lifeStep,
  (cells, width) => {
    // Updating in place lets a cell see neighbours from the next generation.
    const out = Uint8Array.from(cells);
    for (let i = 0; i < out.length; i += 1) out[i] = systems.lifeStep(out, width)[i] ?? 0;
    return out;
  },
  (step) => {
    const w = 12;
    const board = (live: readonly Point[]): Uint8Array => {
      const cells = new Uint8Array(w * w);
      for (const [x, y] of live) cells[((y + w) % w) * w + ((x + w) % w)] = 1;
      return cells;
    };
    const glider: Point[] = [
      [1, 0],
      [2, 1],
      [0, 2],
      [1, 2],
      [2, 2],
    ];
    let cells = board(glider);
    for (let n = 0; n < 4 * w; n += 1) {
      if (n % 4 === 0) {
        const moved = glider.map(([x, y]): Point => [x + n / 4, y + n / 4]);
        assert.deepEqual(cells, board(moved.map(([x, y]): Point => [x % w, y % w])));
      }
      cells = step(cells, w);
    }
    assert.deepEqual(cells, board(glider), "back at the start on the torus");
    const block: Point[] = [
      [5, 5],
      [6, 5],
      [5, 6],
      [6, 6],
    ];
    assert.deepEqual(step(board(block), w), board(block));
    // Seven wide and three high: a row of three wraps over the top and bottom edges.
    const wide = Uint8Array.from({ length: 21 }, (_, i) => Number(i >= 1 && i <= 3));
    const turned = Uint8Array.from({ length: 21 }, (_, i) => Number(i % 7 === 2));
    assert.deepEqual(step(wide, 7), turned, "width and height differ");
    // Birth on 3 and survival on 2 or 3, for every count of neighbours.
    const around = [-1, 0, 1].flatMap((y) => [-1, 0, 1].map((x): Point => [x, y]));
    const ring = around.filter(([x, y]) => x !== 0 || y !== 0);
    for (let n = 0; n <= 8; n += 1) {
      const live = ring.slice(0, n).map(([x, y]): Point => [x + 5, y + 5]);
      const centre = 5 * w + 5;
      assert.equal(step(board(live), w)[centre], Number(n === 3), "birth");
      assert.equal(step(board([...live, [5, 5]]), w)[centre], Number(n === 2 || n === 3), "stay");
    }
  },
);

const algae = { A: "AB", B: "A" };
const lsystem = experiment<typeof systems.rewrite>(
  "systems.ts#rewrite",
  systems.rewrite,
  (axiom, rules, n) => {
    let word = axiom;
    // One rule after another, so later rules see the output of earlier ones.
    for (let i = 0; i < n; i += 1)
      for (const [k, v] of Object.entries(rules)) word = word.replaceAll(k, v);
    return word;
  },
  (f) => {
    const words = Array.from({ length: 15 }, (_, n) => f("A", algae, n));
    for (let n = 2; n < words.length; n += 1) {
      assert.equal(words[n], (words[n - 1] ?? "") + (words[n - 2] ?? ""), "Fibonacci word");
    }
    assert.equal(f("A[+x]", algae, 1), "AB[+x]", "constants are kept");
    assert.equal(f("ABA", { B: "" }, 1), "AA", "a rule may erase a symbol");
    assert.equal(f("🌱A", { "🌱": "A🌱" }, 2), "AA🌱A", "one symbol is one code point");
  },
);

const koch = experiment<(n: number) => Point[]>(
  "systems.ts#turtle",
  (n) => systems.turtle(systems.rewrite("F--F--F", { F: "F+F--F+F" }, n), 60, 3 ** -n),
  (n) => systems.turtle(systems.rewrite("F--F--F", { F: "F-F++F-F" }, n), 60, 3 ** -n),
  (f) => {
    for (let n = 0; n <= 5; n += 1) {
      const points = f(n);
      assert.equal(points.length, 3 * 4 ** n + 1, "segment count");
      each(points.at(-1) ?? [], [0, 0], 1e-9, "the curve closes");
      const want = (Math.sqrt(3) / 4) * (1 + (3 / 5) * (1 - (4 / 9) ** n));
      // The axiom turns right, so with y up the curve runs clockwise.
      near(area(points), -want, 1e-9, "enclosed area and direction");
      each(points[1] ?? [], [3 ** -n, 0], 1e-12, "starts along x");
    }
  },
);

const triangulate = experiment<typeof geometry.delaunay>(
  "geometry.ts#delaunay",
  geometry.delaunay,
  (points) => {
    // A valid triangulation of the hull and interior that ignores the circle test.
    const order = points
      .map((_, i) => i)
      .sort((a, b) => (points[a]?.[0] ?? 0) - (points[b]?.[0] ?? 0));
    return order.slice(2).map((c, k) => [order[k] ?? 0, order[k + 1] ?? 0, c]);
  },
  (f) => {
    const unit = cloud(60, 11);
    const shape = f(unit);
    // Size and position do not matter.
    for (const [scale, shift] of [
      [1e-6, 0],
      [0.01, 0],
      [1e6, 0],
      [1, 1000],
    ] as const) {
      const moved = unit.map(([x, y]): Point => [x * scale + shift, y * scale + shift]);
      assert.deepEqual(f(moved), shape, "another size or place");
    }
    const points = unit;
    const at = (i: number): Point => points[i] ?? [0, 0];
    const triangles = shape;
    let covered = 0;
    for (const [i, j, k] of triangles) {
      const [a, b, c] = [at(i), at(j), at(k)];
      covered += Math.abs(turn(a, b, c)) / 2;
      const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
      const s = (p: Point): number => p[0] ** 2 + p[1] ** 2;
      const x = (s(a) * (b[1] - c[1]) + s(b) * (c[1] - a[1]) + s(c) * (a[1] - b[1])) / d;
      const y = (s(a) * (c[0] - b[0]) + s(b) * (a[0] - c[0]) + s(c) * (b[0] - a[0])) / d;
      const r = Math.hypot(a[0] - x, a[1] - y);
      for (const p of points) {
        assert.ok(Math.hypot(p[0] - x, p[1] - y) >= r - 1e-9, "a point inside a circumcircle");
      }
    }
    // Gift wrapping gives the hull without using either example.
    const hull: Point[] = [];
    let p = points.reduce((a, b) => (b[0] < a[0] ? b : a));
    do {
      hull.push(p);
      const o = p;
      p = points.reduce((a, b) => (a === o || (b !== o && turn(o, a, b) < 0) ? b : a));
    } while (p !== hull[0]);
    assert.equal(triangles.length, 2 * points.length - 2 - hull.length, "Euler's formula");
    near(covered, Math.abs(area(hull)), 1e-9, "the triangles cover the hull once");
  },
);

const hull = experiment<typeof geometry.convexHull>(
  "geometry.ts#convexHull",
  geometry.convexHull,
  (points) => {
    const c = [0.5, 0.5] as const;
    const angle = (p: Point): number => Math.atan2(p[1] - c[1], p[0] - c[0]);
    return [...points].sort((a, b) => angle(a) - angle(b));
  },
  (f) => {
    const grid = Array.from({ length: 25 }, (_, i): Point => [i % 5, Math.floor(i / 5)]);
    assert.equal(f(grid).length, 4, "points along an edge are left out");
    // Shared x values, listed out of order in y.
    const columns = [5, 0, 4, 1, 3, 2].flatMap((y) => [2, 0, 1].map((x): Point => [x, y]));
    for (const points of [cloud(80, 21), cloud(3, 22), grid, columns]) {
      const h = f(points);
      h.forEach((a, i) => {
        const b = h[(i + 1) % h.length] ?? a;
        assert.ok(points.includes(a), "only input points");
        for (const p of points) assert.ok(turn(a, b, p) >= -1e-12, "a point outside an edge");
      });
    }
  },
);

const disc = experiment<(seed: number) => Point[]>(
  "geometry.ts#poissonDisc",
  (seed) => geometry.poissonDisc(1, 1, 0.05, inputs(seed)),
  (seed) => geometry.poissonDisc(1, 1, 0.05, inputs(seed), 1),
  (f) => {
    for (const seed of [1, 2, 3, 4]) {
      const points = f(seed);
      // Discs of radius r/2 cannot overlap. With 30 tries, 100 seeds gave 249 to 269 points here,
      // with 10 tries 217 to 248, and with 3 tries at most 212.
      assert.ok(points.length > 225 && points.length < 540, String(points.length));
      points.forEach((a, i) => {
        assert.ok(a[0] >= 0 && a[0] < 1 && a[1] >= 0 && a[1] < 1, "inside the box");
        for (const b of points.slice(i + 1)) {
          assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) >= 0.05, "two points too close");
        }
      });
    }
  },
);

const bezier = experiment<typeof geometry.deCasteljau>(
  "geometry.ts#deCasteljau",
  geometry.deCasteljau,
  (control, t) => {
    const k = Math.min(control.length - 2, Math.floor(t * (control.length - 1)));
    return geometry.deCasteljau(control.slice(k, k + 2), t * (control.length - 1) - k);
  },
  (f) => {
    for (const degree of [1, 2, 3, 5]) {
      const control = cloud(degree + 1, 30 + degree);
      for (const t of [0, 0.2, 0.5, 0.9, 1]) {
        const want = [0, 0];
        let choose = 1;
        control.forEach((p, i) => {
          const weight = choose * t ** i * (1 - t) ** (degree - i);
          want[0] = (want[0] ?? 0) + weight * p[0];
          want[1] = (want[1] ?? 0) + weight * p[1];
          choose = (choose * (degree - i)) / (i + 1);
        });
        each(f(control, t), want, 1e-12, "Bernstein form");
      }
    }
  },
);

const xoshiro = experiment<typeof random.xoshiro128ss>(
  "random.ts#xoshiro128ss",
  random.xoshiro128ss,
  ([a, b, c, d]) => random.xoshiro128ss([b, a, c, d]),
  (f) => {
    // Computed separately in Python with unbounded integers.
    const next = f([1, 2, 3, 4]);
    assert.deepEqual(
      Array.from({ length: 6 }, next),
      [11520, 0, 5927040, 70819200, 2031721883, 1637235492],
    );
    const bits = f([9, 8, 7, 6]);
    const ones = Array.from({ length: 4000 }, () => bits().toString(2).replaceAll("0", "").length);
    near(ones.reduce((a, b) => a + b, 0) / 4000, 16, 0.2, "half of the bits are set");
    // The recurrence with unbounded integers, from states with small, large and zero words.
    const m = 2n ** 32n;
    const turned = (x: bigint, k: bigint): bigint => ((x << k) | (x >> (32n - k))) % m;
    const words = [0, 1, 2, 3, 4, 5, 6, 7, 2 ** 31, 2 ** 32 - 1];
    for (const word of words) {
      for (const place of [0, 1, 2, 3]) {
        const state = [11, 22, 33, 44] as [number, number, number, number];
        state[place] = word;
        let [a, b, c, d] = state.map(BigInt) as [bigint, bigint, bigint, bigint];
        const got = f(state);
        for (let i = 0; i < 20; i += 1) {
          assert.equal(got(), Number((turned((b * 5n) % m, 7n) * 9n) % m), "the recurrence");
          const [c2, d2] = [c ^ a, d ^ b];
          [a, b, c, d] = [a ^ d2, b ^ c2, c2 ^ ((b << 9n) % m), turned(d2, 11n)];
        }
      }
    }
    assert.doesNotThrow(() => f([5, 0, 0, 0]), "only the all-zero state is refused");
    assert.throws(() => f([0, 0, 0, 0]), RangeError);
  },
);

const permute = experiment<typeof random.shuffle>(
  "random.ts#shuffle",
  random.shuffle,
  (items, pick) => {
    const out = [...items];
    out.forEach((_, i) => {
      const j = pick(out.length);
      [out[i], out[j]] = [out[j] as (typeof out)[number], out[i] as (typeof out)[number]];
    });
    return out;
  },
  (f) => {
    // Runs every possible sequence of picks and counts the outcomes exactly.
    const counts = new Map<string, number>();
    const explore = (script: readonly number[]): void => {
      let used = 0;
      let open = 0;
      const out = f(["a", "b", "c", "d"], (n) => {
        const pick = script[used];
        used += 1;
        if (pick === undefined && open === 0) open = n;
        return pick ?? 0;
      });
      if (open === 0) counts.set(out.join(""), (counts.get(out.join("")) ?? 0) + 1);
      else for (let i = 0; i < open; i += 1) explore([...script, i]);
    };
    explore([]);
    assert.equal(counts.size, 24);
    assert.equal(new Set(counts.values()).size, 1, "every order is equally likely");
  },
);

const halton = experiment<typeof random.radicalInverse>(
  "random.ts#radicalInverse",
  random.radicalInverse,
  (i, base) => (i / base) % 1,
  (f) => {
    each(
      [1, 2, 3, 4, 5].map((i) => f(i, 2)),
      [1 / 2, 1 / 4, 3 / 4, 1 / 8, 5 / 8],
      0,
      "base 2",
    );
    assert.equal(f(2 ** 40, 2), 2 ** -41, "indices beyond 32 bits");
    for (const base of [2, 3, 5]) {
      const block = base ** 4;
      const cells = new Set<number>();
      for (let i = 0; i < block; i += 1) {
        const digits = Array.from(i.toString(base)).reverse().join("");
        near(f(i, base), parseInt(digits, base) / base ** digits.length, 1e-12, "digits reversed");
        cells.add(Math.floor(f(i, base) * block + 1e-6));
      }
      assert.equal(cells.size, block, "one point in each interval");
    }
  },
);

const pearson = { du: 0.16, dv: 0.08, feed: 0.035, kill: 0.065, dt: 1 };
const grayScott = experiment<typeof systems.grayScottStep>(
  "systems.ts#grayScottStep",
  systems.grayScottStep,
  (u, v, w, p) => {
    // The second field reads the first after it has already moved on.
    const first = systems.grayScottStep(u, v, w, p);
    return { u: first.u, v: systems.grayScottStep(first.u, v, w, p).v };
  },
  (step) => {
    const [w, h] = [16, 12];
    const r = inputs(4);
    const u = Float64Array.from({ length: w * h }, r);
    const v = Float64Array.from({ length: w * h }, () => r() / 2);
    const sum = (f: Float64Array): number => f.reduce((a, b) => a + b, 0);
    // Diffusion and reaction move mass about. Only feed and removal change the total.
    const next = step(u, v, w, pearson);
    const { feed, kill, dt } = pearson;
    const want = sum(u) + sum(v) + dt * (feed * (w * h - sum(u)) - (feed + kill) * sum(v));
    near(sum(next.u) + sum(next.v), want, 1e-9, "mass balance");
    const rest = step(new Float64Array(w * h).fill(1), new Float64Array(w * h), w, pearson);
    assert.ok(rest.u.every((x) => x === 1) && rest.v.every((x) => x === 0), "the empty state");
    // A uniform state does not diffuse, which leaves the reaction: 0.5 · 0.4² = 0.08.
    const flat = (x: number): Float64Array => new Float64Array(w * h).fill(x);
    const mixed = step(flat(0.5), flat(0.4), w, pearson);
    near(mixed.u[0] ?? NaN, 0.5 - 0.08 + 0.035 * 0.5, 1e-12, "reaction and feed");
    near(mixed.v[0] ?? NaN, 0.4 + 0.08 - 0.1 * 0.4, 1e-12, "reaction and removal");
    // Without reaction a cosine wave keeps its shape and shrinks by a known factor.
    const still = { ...pearson, feed: 0, kill: 0 };
    for (const [across, period] of [
      [true, w],
      [false, h],
    ] as const) {
      const wave = Float64Array.from({ length: w * h }, (_, i) =>
        Math.cos((2 * Math.PI * (across ? i % w : Math.floor(i / w))) / period),
      );
      const shrink = (d: number): number[] =>
        Array.from(wave, (x) => x * (1 + d * (2 * Math.cos((2 * Math.PI) / period) - 2)));
      each([...step(wave, flat(0), w, still).u], shrink(0.16), 1e-12, "diffusion of u");
      each([...step(flat(0), wave, w, still).v], shrink(0.08), 1e-12, "diffusion of v");
    }
  },
);

const flock = experiment<typeof systems.flockStep>(
  "systems.ts#flockStep",
  systems.flockStep,
  (boids, radius, dt) =>
    // Steers towards the mean position as if it were a direction.
    systems.flockStep(boids, radius, dt).map((b, i) => {
      const from = boids[i] ?? b;
      const mean = boids.reduce((s, o) => s + o.at[0], 0) / boids.length;
      return { at: b.at, velocity: [b.velocity[0] + 0.05 * mean, from.velocity[1]] };
    }),
  (step) => {
    const [at, velocity] = [cloud(12, 41), cloud(12, 42)];
    const boids = at.map((p, i) => ({ at: p, velocity: velocity[i] ?? p }));
    // The rules use relative positions only, so moving or turning the world changes nothing.
    const [c, s] = [Math.cos(0.7), Math.sin(0.7)];
    const rotate = ([x, y]: Point): Point => [c * x - s * y, s * x + c * y];
    const move = ([x, y]: Point): Point => [rotate([x, y])[0] + 5, rotate([x, y])[1] - 3];
    const moved = step(
      boids.map((b) => ({ at: move(b.at), velocity: rotate(b.velocity) })),
      0.5,
      0.1,
    );
    step(boids, 0.5, 0.1).forEach((b, i) => {
      each(moved[i]?.at ?? [], move(b.at), 1e-9, "position");
      each(moved[i]?.velocity ?? [], rotate(b.velocity), 1e-9, "velocity");
    });
    const alone = step([{ at: [2, 3], velocity: [1, 0] }], 1, 0.5)[0];
    assert.deepEqual(alone, { at: [2.5, 3], velocity: [1, 0] }, "a lone boid flies straight");
    // Two boids show each rule by itself. With these weights attraction and repulsion balance
    // at a distance of 2.
    const closing = (gap: number, speed: number): number => {
      const [a, b] = step(
        [
          { at: [0, 0], velocity: [0, 0] },
          { at: [gap, 0], velocity: [0, speed] },
        ],
        10,
        1,
      );
      return speed === 0
        ? (a?.velocity[0] ?? 0) - (b?.velocity[0] ?? 0)
        : (b?.velocity[1] ?? 0) - (a?.velocity[1] ?? 0);
    };
    near(closing(4, 0), 2 * (0.05 * 4 - 0.2 / 4), 1e-12, "a far pair moves together");
    near(closing(1, 0), 2 * (0.05 - 0.2), 1e-12, "a close pair moves apart");
    near(closing(2, 1), 0.8, 1e-12, "velocities become more alike");
    // Three neighbours of the first boid, one of them out of reach, over half a time unit. Each of
    // the two near ones pulls with 0.05 · 4 − 0.2 / 4 = 0.15, and the mean halves that per axis.
    const still = ([x, y]: Point): systems.Boid => ({ at: [x, y], velocity: [0, 0] });
    const spots: Point[] = [
      [0, 0],
      [4, 0],
      [0, 4],
      [50, 0],
    ];
    const [first, , , distant] = step(spots.map(still), 5, 0.5);
    each(first?.velocity ?? [], [0.0375, 0.0375], 1e-12, "the mean over near neighbours");
    each(first?.at ?? [], [0.01875, 0.01875], 1e-12, "moves with the new velocity");
    assert.deepEqual(distant, still([50, 0]), "nothing within the radius");
    const order = boids.map((_, i) => (i * 5) % 12);
    const shuffled = step(
      order.map((i) => boids[i] ?? { at: [0, 0], velocity: [0, 0] }),
      0.5,
      0.1,
    );
    const plain = step(boids, 0.5, 0.1);
    order.forEach((i, k) => {
      each(shuffled[k]?.at ?? [], plain[i]?.at ?? [], 1e-12, "the order of boids does not matter");
    });
  },
);

interface Transfer {
  readonly decode: (c: number) => number;
  readonly encode: (c: number) => number;
}
const transfer = experiment<Transfer>(
  "graphics.ts#srgbToLinear",
  { decode: graphics.srgbToLinear, encode: graphics.linearToSrgb },
  { decode: (c) => c ** 2.2, encode: (c) => c ** (1 / 2.2) },
  ({ decode, encode }) => {
    // Values from three 0.188.0 (0x80) and color.js 0.6.1 (rebeccapurple).
    near(decode(128 / 255), 0.21586050010324415, 1e-9, "mid grey");
    each([0.4, 0.2, 0.6].map(decode), [0.13286832, 0.0331047666, 0.3185467781], 1e-8, "purple");
    for (let i = 0; i <= 255; i += 1) near(encode(decode(i / 255)), i / 255, 1e-9, "round trip");
    near(decode(-0.4), -0.13286832, 1e-8, "negative values are mirrored");
    // Older texts switch at 0.03928. These two points lie between the old and the new threshold.
    near(decode(0.04), 0.04 / 12.92, 1e-12, "the linear piece reaches 0.04045");
    near(encode(0.0031), 0.0031 * 12.92, 1e-12, "and 0.0031308 on the way back");
    near(decode(0.04045 + 1e-9), decode(0.04045), 1e-6, "no step where the pieces meet");
  },
);

const perceptual = experiment<typeof graphics.oklab>(
  "graphics.ts#oklab",
  graphics.oklab,
  ([r, g, b]) =>
    graphics.oklab([graphics.linearToSrgb(r), graphics.linearToSrgb(g), graphics.linearToSrgb(b)]),
  (f) => {
    // Values from color.js 0.6.1, which uses matrices recalculated for CSS.
    each(f([1, 0, 0]), [0.6279553639, 0.2248630684, 0.1258462773], 2e-5, "red");
    each(
      f([0.13286832, 0.0331047666, 0.3185467781]),
      [0.440271796, 0.0881767612, -0.1338643575],
      2e-5,
      "rebeccapurple",
    );
    for (const g of [0.01, 0.2, 1]) each(f([g, g, g]), [Math.cbrt(g), 0, 0], 1e-6, "greys");
  },
);

const over = experiment<typeof graphics.sourceOver>(
  "graphics.ts#sourceOver",
  graphics.sourceOver,
  (s, d) => {
    const k = 1 - s[3];
    const mix = (a: number, b: number): number => a * s[3] + b * k;
    return [mix(s[0], d[0]), mix(s[1], d[1]), mix(s[2], d[2]), s[3] + d[3] * k];
  },
  (f) => {
    // Half-covering red over green, worked out by hand. Colours are multiplied by alpha.
    each(f([0.5, 0, 0, 0.5], [0, 1, 0, 1]), [0.5, 0.5, 0, 1], 1e-12, "over an opaque colour");
    each(f([0.5, 0, 0, 0.5], [0, 0.5, 0, 0.5]), [0.5, 0.25, 0, 0.75], 1e-12, "over a clear one");
    const r = inputs(8);
    const colour = (): graphics.Rgba => {
      const a = r();
      return [r() * a, r() * a, r() * a, a];
    };
    for (let i = 0; i < 50; i += 1) {
      const [a, b, c] = [colour(), colour(), colour()];
      each(f(f(a, b), c), f(a, f(b, c)), 1e-12, "grouping layers does not matter");
      each(f([0, 0, 0, 0], a), a, 0, "a clear layer changes nothing");
      each(f([0.1, 0.2, 0.3, 1], a), [0.1, 0.2, 0.3, 1], 1e-12, "an opaque layer hides");
    }
  },
);

const density = experiment<typeof graphics.backingStore>(
  "graphics.ts#backingStore",
  graphics.backingStore,
  (width, height) => ({ width, height, scaleX: 1, scaleY: 1 }),
  (f) => {
    for (const [w, h, ratio] of [
      [300, 150, 1],
      [300, 150, 2],
      [333, 101, 1.5],
      [7, 5, 2.625],
      [303, 303, 1.25],
    ] as const) {
      const s = f(w, h, ratio);
      assert.ok(Number.isInteger(s.width) && Number.isInteger(s.height), "whole pixels");
      assert.ok(Math.abs(s.width - w * ratio) <= 0.5 && Math.abs(s.height - h * ratio) <= 0.5);
      each([w * s.scaleX, h * s.scaleY], [s.width, s.height], 1e-9, "drawing fills the bitmap");
    }
  },
);

const arc = experiment<typeof geometry.arcCenter>(
  "geometry.ts#arcCenter",
  geometry.arcCenter,
  (from, to, radii, rotation, large, positive) =>
    geometry.arcCenter(from, to, radii, rotation, large, !positive),
  (f) => {
    const at = (a: geometry.Arc, rotation: number, angle: number): Point => {
      const [x, y] = [a.rx * Math.cos(angle), a.ry * Math.sin(angle)];
      const [c, s] = [Math.cos(rotation), Math.sin(rotation)];
      return [a.center[0] + c * x - s * y, a.center[1] + s * x + c * y];
    };
    const [from, to]: [Point, Point] = [
      [1, 2],
      [4, 3],
    ];
    for (const radii of [
      [3, 2],
      [5, 5],
      [0.5, 0.2],
    ] as const) {
      for (const rotation of [0, 0.6]) {
        for (const large of [true, false]) {
          for (const positive of [true, false]) {
            const a = f(from, to, radii, rotation, large, positive);
            each(at(a, rotation, a.start), from, 1e-6, "start");
            each(at(a, rotation, a.start + a.sweep), to, 1e-6, "end");
            assert.equal(a.sweep > 0, positive, "direction");
            if (radii[0] > 1) assert.equal(Math.abs(a.sweep) > Math.PI, large, "size");
            else near(Math.abs(a.sweep), Math.PI, 1e-6, "scaled radii give half an ellipse");
            const signed = f(from, to, [-radii[0], -radii[1]], rotation, large, positive);
            assert.deepEqual(signed, a, "the signs of the radii are ignored");
          }
        }
      }
    }
  },
);

const box = experiment<typeof geometry.boxDistance>(
  "geometry.ts#boxDistance",
  geometry.boxDistance,
  (p, half) => Math.max(Math.abs(p[0]) - half[0], Math.abs(p[1]) - half[1]),
  (f) => {
    for (const half of [
      [1, 0.5],
      [0.3, 1.2],
    ] as const) {
      const edge: Point[] = [];
      for (let i = 0; i <= 2000; i += 1) {
        const t = (i / 2000) * 2 - 1;
        edge.push([t * half[0], half[1]], [t * half[0], -half[1]]);
        edge.push([half[0], t * half[1]], [-half[0], t * half[1]]);
      }
      for (const [x, y] of cloud(100, 51).map(([a, b]): Point => [a * 4 - 2, b * 4 - 2])) {
        const nearest = Math.min(...edge.map(([a, b]) => Math.hypot(a - x, b - y)));
        const inside = Math.abs(x) < half[0] && Math.abs(y) < half[1];
        near(f([x, y], half), inside ? -nearest : nearest, 1e-3, "distance to the outline");
      }
    }
  },
);

const lcg = experiment<typeof random.p5Random>(
  "random.ts#p5Random",
  random.p5Random,
  (seed) => {
    let state = seed;
    // 32-bit multiplication without the unsigned step.
    return () => (state = (Math.imul(1664525, state) + 1013904223) | 0) / 4294967296;
  },
  (f) => {
    // Printed by `randomSeed(42)` and five calls of `random()` in p5 2.4.0.
    const p5 = [
      0.2523451747838408, 0.08812504541128874, 0.5772811982315034, 0.22255426598712802,
      0.37566019711084664,
    ];
    assert.deepEqual(Array.from({ length: 5 }, f(42)), p5);
    // Seeds are reduced to 32 bits.
    for (const [seed, same] of [
      [-1, 2 ** 32 - 1],
      [1.5, 1],
      [2 ** 32 + 7, 7],
    ] as const) {
      const first = ((1664525n * BigInt(same) + 1013904223n) % 2n ** 32n) * 2n ** 20n;
      assert.equal(f(seed)(), Number(first) / 2 ** 52, "first value for a reduced seed");
    }
    // Seeds worked out backwards, so that the first state is the largest one and then zero.
    assert.equal(f(653637408)(), (2 ** 32 - 1) / 2 ** 32, "largest state");
    assert.equal(f(634785765)(), 0, "zero");
  },
);

const rotation = experiment<typeof graphics.slerp>(
  "graphics.ts#slerp",
  graphics.slerp,
  (a, b, t) => {
    const mix = a.map((x, i) => x * (1 - t) + (b[i] ?? 0) * t);
    const length = Math.hypot(...mix);
    return mix.map((x) => x / length) as unknown as graphics.Quaternion;
  },
  (f) => {
    // Quaternion.slerp in three 0.188.0, from 0.2 rad about z to 2 rad about y.
    const a = [0, 0, Math.sin(0.1), Math.cos(0.1)] as const;
    const b = [0, Math.sin(1), 0, Math.cos(1)] as const;
    each(f(a, b, 0.25), [0, 0.247671766131, 0.080913005088, 0.965459363137], 1e-10, "three");
    const angle = (p: readonly number[], q: readonly number[]): number =>
      Math.acos(Math.min(1, Math.abs(p.reduce((s, x, i) => s + x * (q[i] ?? 0), 0))));
    for (const t of [0.1, 0.4, 0.8]) near(angle(a, f(a, b, t)), t * angle(a, b), 1e-9, "speed");
    const minus = b.map((x) => -x) as unknown as graphics.Quaternion;
    near(angle(f(a, minus, 0.3), f(a, b, 0.3)), 0, 1e-7, "q and -q are the same rotation");
    // About one axis the answer is simply a part of the angle, however small that is.
    for (const half of [0, 1e-9, 0.01, 0.1, 0.5, 1.2]) {
      const end = [0, 0, Math.sin(half), Math.cos(half)] as const;
      const want = [0, 0, Math.sin(0.3 * half), Math.cos(0.3 * half)];
      each(f([0, 0, 0, 1], end, 0.3), want, 1e-12, "a turn about one axis");
    }
  },
);

const working = experiment<(hex: number) => number[]>(
  "graphics.ts#srgbToLinear",
  (hex) => [hex >> 16, hex >> 8, hex].map((c) => graphics.srgbToLinear((c & 255) / 255)),
  (hex) => [hex >> 16, hex >> 8, hex].map((c) => (c & 255) / 255),
  (f) => {
    // new Color(0xff8000).toArray() in three 0.188.0.
    each(f(0xff8000), [1, 0.21586050010324415, 0], 1e-9, "working colour");
    each(
      f(0x0a0a0a),
      [1, 1, 1].map((x) => (x * 10) / 255 / 12.92),
      1e-12,
      "a dark colour",
    );
  },
);

const depth = experiment<typeof graphics.projectedDepth>(
  "graphics.ts#projectedDepth",
  graphics.projectedDepth,
  (d, n, f) => graphics.projectedDepth(d, n, f, "minus-one-to-one"),
  (f) => {
    // PerspectiveCamera in three 0.188.0 with near 1 and far 100, in both coordinate systems.
    const seen = (range: "minus-one-to-one" | "zero-to-one"): number[] =>
      [1, 10, 100].map((d) => f(d, 1, 100, range));
    each(seen("minus-one-to-one"), [-1, 0.818181818181818, 1], 1e-12, "WebGL");
    each(seen("zero-to-one"), [0, 0.909090909090909, 1], 1e-12, "WebGPU");
    // The same camera with near 0.5, at distance 2.
    near(f(2, 0.5, 100, "minus-one-to-one"), 0.507537688442211, 1e-12, "WebGL, another near");
    near(f(2, 0.5, 100, "zero-to-one"), 0.753768844221106, 1e-12, "WebGPU, another near");
  },
);

const layout = experiment<typeof graphics.structLayout>(
  "graphics.ts#structLayout",
  graphics.structLayout,
  (members) => {
    const size = { f32: 4, vec2f: 8, vec3f: 12, vec4f: 16, mat3x3f: 36, mat4x4f: 64 };
    let end = 0;
    const offsets = members.map((m) => (end += size[m]) - size[m]);
    return { offsets, size: end };
  },
  (f) => {
    // Worked by hand from the published align and size table.
    assert.deepEqual(f(["f32", "vec3f", "f32"]), { offsets: [0, 16, 28], size: 32 });
    assert.deepEqual(f(["vec3f", "f32", "vec2f"]), { offsets: [0, 12, 16], size: 32 });
    assert.deepEqual(f(["f32", "mat3x3f", "f32"]), { offsets: [0, 16, 64], size: 80 });
    assert.deepEqual(f(["vec3f", "vec3f"]), { offsets: [0, 16], size: 32 });
    assert.deepEqual(f(["vec4f", "f32"]), { offsets: [0, 16], size: 32 });
    assert.deepEqual(f(["f32", "vec2f"]), { offsets: [0, 8], size: 16 });
    assert.deepEqual(f(["vec2f", "vec4f"]), { offsets: [0, 16], size: 32 });
    assert.deepEqual(f(["f32", "mat4x4f", "f32"]), { offsets: [0, 16, 80], size: 96 });
  },
);

type Player = (times: readonly number[], frame: number) => number;
const pendulum = (s: Point, dt: number): Point => {
  const w = s[1] - Math.sin(s[0]) * dt;
  return [s[0] + w * dt, w];
};
const frames = experiment<Player>(
  "graphics.ts#replay",
  (_times, frame) => graphics.replay<Point>([1, 0], (s) => pendulum(s, 1 / 60), frame)[0],
  (times, frame) => {
    let s: Point = [1, 0];
    for (let i = 1; i <= frame; i += 1) {
      s = pendulum(s, ((times[i] ?? 0) - (times[i - 1] ?? 0)) / 1000);
    }
    return s[0];
  },
  (play) => {
    const steady = Array.from({ length: 121 }, (_, i) => (i * 1000) / 60);
    const uneven = steady.map((t, i) => t + (i % 7) * 1.3);
    assert.equal(play(steady, 120), play(uneven, 120), "frame 120 does not depend on timing");
    near(play(steady, 0), 1, 0, "frame 0 is the start");
    near(play(steady, 1), 1 - Math.sin(1) / 3600, 1e-9, "one step reaches frame 1");
  },
);

const bundle = experiment<typeof graphics.bundleDigest>(
  "graphics.ts#bundleDigest",
  graphics.bundleDigest,
  (files) =>
    Object.entries(files)
      .map(([n, b]) => n + Buffer.from(b).toString())
      .join(""),
  (f) => {
    const b = (s: string): Uint8Array => Buffer.from(s);
    const base = f({ "a.js": b("one"), "b.js": b("two") });
    assert.equal(base, f({ "b.js": b("two"), "a.js": b("one") }), "order of listing");
    const changed = [
      { "a.js": b("one"), "b.js": b("twO") },
      { "a.js": b("one"), "c.js": b("two") },
      { "a.js": b("oneb.jstwo") },
      { "a.js": b("one"), "b.js": b("two"), "": b("") },
    ].map(f);
    assert.equal(new Set([base, ...changed]).size, 5, "every change shows");
    // By bytes U+FF5E (EF…) comes before U+1F331 (F0…). By UTF-16 units it comes after.
    const line = (name: string): string =>
      `"${name}" 0 ${createHash("sha256").update("").digest("hex")}\n`;
    assert.equal(
      f({ "\u{1F331}": b(""), "\uFF5E": b("") }),
      createHash("sha256")
        .update(`${line("\uFF5E")}${line("\u{1F331}")}`)
        .digest("hex"),
      "names are sorted by bytes",
    );
    // The well-known SHA-256 test vector for "abc".
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const inner = `"x" 3 ${abc}\n`;
    assert.equal(f({ x: b("abc") }), createHash("sha256").update(inner).digest("hex"));
  },
);

/** Keyed by card ID. */
export const EXPERIMENTS: Readonly<Record<string, Experiment>> = {
  "mandelbrot-escape-time": escape,
  "ifs-chaos-game": chaos,
  "gradient-noise": gradient,
  "fractal-octave-sum": octaves,
  "cellular-noise": worley,
  "elementary-automaton": elementary,
  "game-of-life": life,
  "d0l-rewriting": lsystem,
  "koch-turtle": koch,
  "delaunay-triangulation": triangulate,
  "convex-hull": hull,
  "poisson-disc": disc,
  "bezier-de-casteljau": bezier,
  xoshiro128ss: xoshiro,
  "fair-shuffle": permute,
  "halton-sequence": halton,
  "gray-scott": grayScott,
  flocking: flock,
  "srgb-transfer": transfer,
  oklab: perceptual,
  "source-over": over,
  "canvas-density": density,
  "svg-arc": arc,
  "p5-seeded-random": lcg,
  "three-slerp": rotation,
  "three-working-color": working,
  "signed-distance-box": box,
  "clip-depth-range": depth,
  "wgsl-struct-layout": layout,
  "frame-indexed-replay": frames,
  "bundle-digest": bundle,
};
