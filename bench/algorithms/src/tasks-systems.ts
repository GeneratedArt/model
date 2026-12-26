import {
  elementaryAutomaton,
  escapeTime,
  euclideanRhythm,
  lifeStep,
  logisticLyapunov,
  mulberry32,
  rewrite,
  rungeKutta4,
} from "./library/index.ts";
import type { Derivative } from "./library/index.ts";
import { defineTask } from "./task.ts";
import { vectors } from "./vectors.ts";

const fractal = defineTask<(cx: number, cy: number, limit: number) => number>({
  id: "escape-time",
  title: "Mandelbrot escape time",
  contract:
    "(cx, cy, limit) => number. Iterations of z → z² + c from z = 0 until |z| > 2, counting from 1, or limit. |z| = 2 has not escaped. RangeError unless limit is a positive integer.",
  reference: escapeTime,
  oracle(run, c) {
    for (const v of vectors.escapeTime)
      c.equal("reference-vector", run(v.cx, v.cy, v.limit), v.value);
    const random = mulberry32(22);
    for (let k = 0; k < 400; k++) {
      const x = random() * 3.5 - 2.5;
      const y = random() * 3 - 1.5;
      const n = run(x, y, 200);
      c.equal("conjugate-symmetry", run(x, -y, 200), n);
      if (n < 200) c.equal("limit-does-not-change-escapes", run(x, y, 1000), n);
      // Closed forms for the two largest components.
      const q = (x - 0.25) ** 2 + y * y;
      const inside = q * (q + x - 0.25) < 0.25 * y * y || (x + 1) ** 2 + y * y < 1 / 16;
      if (inside) c.equal("known-interior-never-escapes", n, 200);
      if (Math.hypot(x, y) > 2) c.equal("far-points-escape-first", n, 1);
    }
    // Just outside the circle of radius 2 it escapes at once. Just inside, on the real axis,
    // it is part of the set.
    for (const d of [1e-3, 1e-6, 1e-9, 1e-12]) {
      c.equal("threshold-is-two", [run(-2 - d, 0, 50), run(0, 2 + d, 50)], [1, 1]);
      c.equal("threshold-is-two", run(-2 + d, 0, 50), 50);
    }
    c.equal("smallest-limit", run(0, 0, 1), 1);
    for (const bad of [0, -1, 1.5, Infinity]) c.rejects("rejects-bad-limit", () => run(0, 0, bad));
  },
  defects: {
    "threshold-too-large": (x, y, limit) => {
      if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit");
      let [a, b] = [0, 0];
      for (let n = 1; n <= limit; n++) {
        [a, b] = [a * a - b * b + x, 2 * a * b + y];
        if (a * a + b * b > 4.0001) return n;
      }
      return limit;
    },
    "off-by-one": (x, y, n) => Math.min(n, escapeTime(x, y, n) + 1),
    "threshold-inclusive": (x, y, n) => (x === -2 && y === 0 ? 1 : escapeTime(x, y, n)),
    "sign-error": (x, y, n) => escapeTime(x, y < 0 ? y * 0.999 : y, n),
    "unbounded-loop": (x, y) => {
      let [a, b, n] = [0, 0, 0];
      while (a * a + b * b <= 4) [a, b, n] = [a * a - b * b + x, 2 * a * b + y, n + 1];
      return n;
    },
  },
});

const board = (size: number, cells: [number, number][]) => {
  const out = new Uint8Array(size * size);
  for (const [x, y] of cells) out[y * size + x] = 1;
  return out;
};
const population = (cells: Uint8Array) => cells.reduce((a, b) => a + b, 0);

const life = defineTask<(width: number, height: number, cells: Uint8Array) => Uint8Array>({
  id: "life-automaton",
  title: "Conway's Life on a torus",
  contract:
    "(width, height, cells) => Uint8Array. One B3/S23 generation, row by row, wrapping at both edges. On a board under three cells wide or high, a cell reached from two sides counts twice. Must not modify cells. RangeError when the length does not match.",
  reference: lifeStep,
  oracle(step, c, seeds) {
    const run = (size: number, cells: Uint8Array, times: number) => {
      let now = cells;
      for (let t = 0; t < times; t++) now = step(size, size, now);
      return now;
    };
    const blinker = board(5, [
      [1, 2],
      [2, 2],
      [3, 2],
    ]);
    const before = blinker.slice();
    c.equal(
      "blinker-turns",
      [...run(5, blinker, 1)],
      [
        ...board(5, [
          [2, 1],
          [2, 2],
          [2, 3],
        ]),
      ],
    );
    c.equal("blinker-period-2", [...run(5, blinker, 2)], [...before]);
    c.equal("input-unchanged", [...blinker], [...before]);
    const block = board(6, [
      [2, 2],
      [3, 2],
      [2, 3],
      [3, 3],
    ]);
    c.equal("block-is-still", [...run(6, block, 1)], [...block]);
    const glider: [number, number][] = [
      [1, 0],
      [2, 1],
      [0, 2],
      [1, 2],
      [2, 2],
    ];
    const moved = (k: number) =>
      board(
        8,
        glider.map(([x, y]) => [(x + k) % 8, (y + k) % 8]),
      );
    c.equal("glider-moves-diagonally", [...run(8, moved(0), 4)], [...moved(1)]);
    c.equal("glider-wraps-both-edges", [...run(8, moved(0), 32)], [...moved(0)]);
    let grid: Uint8Array = board(64, [
      [17, 16],
      [18, 16],
      [16, 17],
      [17, 17],
      [17, 18],
    ]);
    const populations = [population(grid)];
    for (let t = 0; t < 200; t++) populations.push(population((grid = step(64, 64, grid))));
    c.equal("reference-population", populations, vectors.lifeRPentomino);
    c.equal("empty-stays-empty", population(run(4, new Uint8Array(16), 1)), 0);
    c.equal("single-cell-torus", [...step(1, 1, new Uint8Array([1]))], [0]);
    // A board repeated sideways and downwards must evolve as copies of itself.
    const random = mulberry32(11);
    for (const [w, h] of [
      [2, 5],
      [5, 2],
      [2, 2],
      [1, 4],
    ] as const) {
      for (let k = 0; k < 8; k++) {
        const small = Uint8Array.from({ length: w * h }, () => Number(random() < 0.5));
        const tile = (cells: Uint8Array) =>
          Uint8Array.from({ length: 9 * w * h }, (_, i) => {
            const [x, y] = [i % (3 * w), Math.floor(i / (3 * w))];
            return cells[(y % h) * w + (x % w)] ?? 0;
          });
        const expected = tile(step(w, h, small));
        c.equal("narrow-boards-wrap-twice", [...step(3 * w, 3 * h, tile(small))], [...expected]);
      }
    }
    // Boards of many sizes, checked by letting each live cell mark its neighbours.
    for (const seed of seeds) {
      const pick = mulberry32(seed);
      const [w, h] = [3 + Math.floor(pick() * 120), 3 + Math.floor(pick() * 120)];
      const cells = Uint8Array.from({ length: w * h }, () => Number(pick() < 0.35));
      const marks = new Map<number, number>();
      const kept = cells.slice();
      kept.forEach((alive, i) => {
        if (!alive) return;
        for (let k = 0; k < 9; k++) {
          if (k === 4) continue;
          const x = ((i % w) + (k % 3) + w - 1) % w;
          const y = (Math.floor(i / w) + Math.floor(k / 3) + h - 1) % h;
          marks.set(y * w + x, (marks.get(y * w + x) ?? 0) + 1);
        }
      });
      const expected = kept.map((alive, i) =>
        marks.get(i) === 3 || (alive && marks.get(i) === 2) ? 1 : 0,
      );
      c.equal("random-boards-of-many-sizes", [...step(w, h, cells)].join(""), expected.join(""));
    }
    // A rectangular board exposes swapped width and height.
    const wide = new Uint8Array(21);
    wide.set([1, 1, 1], 9);
    c.equal(
      "rectangular-board",
      [...step(7, 3, wide)].flatMap((v, i) => (v ? [i] : [])),
      [3, 10, 17],
    );
    c.rejects("rejects-wrong-length", () => step(3, 3, new Uint8Array(8)));
  },
  defects: {
    "updates-in-place": (w, h, cells) => {
      if (cells.length !== w * h) throw new RangeError("size");
      for (let i = 0; i < cells.length; i++) {
        let n = 0;
        for (const dy of [-1, 0, 1]) {
          for (const dx of [-1, 0, 1]) {
            const x = ((i % w) + dx + w) % w;
            const y = (Math.floor(i / w) + dy + h) % h;
            if (dx || dy) n += cells[y * w + x] ?? 0;
          }
        }
        cells[i] = n === 3 || (n === 2 && cells[i]) ? 1 : 0;
      }
      return cells;
    },
    "still-above-width-64": (w, h, cells) => (w > 64 ? cells.slice() : lifeStep(w, h, cells)),
    "no-wrap": (w, h, cells) => {
      const big = new Uint8Array((w + 2) * (h + 2));
      if (cells.length !== w * h) throw new RangeError("size");
      cells.forEach((v, i) => (big[(Math.floor(i / w) + 1) * (w + 2) + (i % w) + 1] = v));
      const next = lifeStep(w + 2, h + 2, big);
      return cells.map((_, i) => next[(Math.floor(i / w) + 1) * (w + 2) + (i % w) + 1] ?? 0);
    },
    "swapped-axes": (w, h, cells) => lifeStep(h, w, cells),
    "counts-a-repeated-neighbour-once": (w, h, cells) => {
      if (cells.length !== w * h) throw new RangeError("size");
      return cells.map((alive, i) => {
        const near = new Set<number>();
        for (const dy of [-1, 0, 1])
          for (const dx of [-1, 0, 1])
            near.add(((Math.floor(i / w) + dy + h) % h) * w + (((i % w) + dx + w) % w));
        near.delete(i);
        const n = [...near].reduce((s, k) => s + (cells[k] ?? 0), 0);
        return n === 3 || (n === 2 && alive) ? 1 : 0;
      });
    },
    "extra-birth-rule": (w, h, cells) => {
      // Six live neighbours also give birth (HighLife).
      const next = lifeStep(w, h, cells);
      return next.map((v, i) => {
        if (v || cells[i]) return v;
        let n = 0;
        for (const dy of [-1, 0, 1])
          for (const dx of [-1, 0, 1]) {
            const [x, y] = [((i % w) + dx + w) % w, (Math.floor(i / w) + dy + h) % h];
            if (dx || dy) n += cells[y * w + x] ?? 0;
          }
        return n === 6 ? 1 : 0;
      });
    },
  },
});

const elementary = defineTask<(rule: number, first: number[], steps: number) => number[][]>({
  id: "elementary-automaton",
  title: "Elementary cellular automaton",
  contract:
    "(rule 0..255, first row of 0 and 1, steps) => rows, first included. Wolfram numbering: neighbourhood left·4 + centre·2 + right selects a bit of rule. Cells beyond either end are 0.",
  reference: elementaryAutomaton,
  oracle(run, c) {
    for (const { rule, width, rows } of vectors.elementary) {
      const first = Array.from({ length: width }, (_, i) => (i === width >> 1 ? 1 : 0));
      c.equal(
        "reference-rows",
        run(rule, first, 16).map((r) => r.join("")),
        rows,
      );
    }
    const width = 129;
    const seed = Array.from({ length: width }, (_, i) => (i === 64 ? 1 : 0));
    run(90, seed, 63).forEach((row, n) => {
      // Rule 90 from one cell is Pascal's triangle modulo 2 (Lucas: C(n, k) is odd iff k ⊆ n).
      const expected = row.map((_, i) => {
        const d = i - 64 + n;
        return d >= 0 && d % 2 === 0 && d / 2 <= n && (n & (d / 2)) === d / 2 ? 1 : 0;
      });
      c.equal("rule-90-is-pascal-mod-2", row, expected);
    });
    c.equal("zero-steps", run(30, [1, 0, 1], 0), [[1, 0, 1]]);
    // Rule 2 needs a live right neighbour and rule 16 a live left one. Neither cell has one.
    c.equal("outside-is-zero", run(2, [1, 0, 0, 0], 1)[1], [0, 0, 0, 0]);
    c.equal("outside-is-zero", run(16, [0, 0, 0, 1], 1)[1], [0, 0, 0, 0]);
    c.equal("empty-row", run(30, [], 2), [[], [], []]);
    for (const bad of [-1, 256, 1.5]) c.rejects("rejects-bad-rule", () => run(bad, [1], 1));
  },
  defects: {
    "mirrored-neighbourhood": (rule, first, steps) =>
      elementaryAutomaton(rule, [...first].reverse(), steps).map((r) => r.reverse()),
    "reversed-bits": (rule, first, steps) => {
      let flipped = 0;
      for (let b = 0; b < 8; b++) flipped |= ((rule >> b) & 1) << (7 - b);
      return elementaryAutomaton(
        rule === flipped || rule < 0 || rule > 255 || rule % 1 ? rule : flipped,
        first,
        steps,
      );
    },
    "wraps-at-the-ends": (rule, first, steps) => {
      const rows = [first];
      if (elementaryAutomaton(rule, [], 0).length === 0) return rows;
      for (let s = 0; s < steps; s++) {
        const row = rows.at(-1) ?? [];
        const at = (i: number) => row.at(i % row.length) ?? 0;
        rows.push(row.map((v, i) => (rule >> (at(i - 1) * 4 + v * 2 + at(i + 1))) & 1));
      }
      return rows;
    },
    "drops-first-row": (rule, first, steps) => elementaryAutomaton(rule, first, steps + 1).slice(1),
  },
});

const lsystem = defineTask<
  (axiom: string, rules: Record<string, string>, steps: number, max: number) => string
>({
  id: "l-system",
  title: "Parallel rewriting",
  contract:
    "(axiom, rules, steps, maxLength) => string. Replaces every symbol at once in each step. Symbols without a rule stay. Throws RangeError, before building it, when a string would exceed maxLength.",
  reference: rewrite,
  oracle(run, c) {
    const algae = { A: "AB", B: "A" };
    const fibonacci = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377];
    c.equal(
      "algae-words",
      [0, 1, 2, 3, 4].map((n) => run("A", algae, n, 1e6)),
      ["A", "AB", "ABA", "ABAAB", "ABAABABA"],
    );
    c.equal(
      "algae-lengths-are-fibonacci",
      fibonacci.map((_, n) => run("A", algae, n, 1e6).length),
      fibonacci,
    );
    // Symbol counts follow the production matrix, whatever the order of symbols.
    const plant = { X: "F+[[X]-X]-F[-FX]+X", F: "FF" };
    let [x, f, other] = [1, 0, 0];
    for (let n = 0; n <= 5; n++) {
      const word = run("X", plant, n, 1e6);
      const count = (s: string) => word.split(s).length - 1;
      c.equal(
        "symbol-counts-follow-matrix",
        [count("X"), count("F"), word.length],
        [x, f, x + f + other],
      );
      [x, f, other] = [4 * x, 2 * f + 3 * x, other + 11 * x];
    }
    c.equal("constants-stay", run("+-[]", plant, 3, 100), "+-[]");
    c.equal("erasing-rule", run("ABA", { A: "" }, 1, 100), "B");
    c.equal("empty-axiom", run("", algae, 5, 100), "");
    c.equal("exact-limit-is-allowed", run("A", { A: "AA" }, 5, 32).length, 32);
    c.rejects("stops-explosive-growth", () => run("A", { A: "A".repeat(10) }, 60, 1000));
    // One step makes 2³⁰ symbols, more than a string can hold. Code that builds the string
    // before checking its length meets the engine's own limit, which is a RangeError too.
    // Code that uses those words for a small overflow chose them itself.
    const refusal = (axiom: string, rule: string) => {
      try {
        run(axiom, { A: rule }, 1, 1000);
        return "accepted";
      } catch (error) {
        return error instanceof RangeError ? error.message : "another error";
      }
    };
    const engine = (words: string) => /invalid (string|array) length/i.test(words);
    const large = refusal("A".repeat(2 ** 10), "A".repeat(2 ** 20));
    c.ok(
      "checks-before-building",
      !engine(large) || engine(refusal("A".repeat(20), "A".repeat(100))),
      () => large,
    );
  },
  defects: {
    "builds-before-checking": (axiom, rules, steps, max) => {
      let text = axiom;
      for (let s = 0; s < steps; s++) {
        text = Array.from(text)
          .map((symbol) => rules[symbol] ?? symbol)
          .join("");
        if (text.length > max) throw new RangeError("too long");
      }
      return text;
    },
    "sequential-rewriting": (axiom, rules, steps, max) => {
      let text = axiom;
      for (let s = 0; s < steps; s++) {
        for (const [from, to] of Object.entries(rules)) text = text.split(from).join(to);
        if (text.length > max) throw new RangeError("too long");
      }
      return text;
    },
    "one-step-short": (axiom, rules, steps, max) =>
      rewrite(axiom, rules, Math.max(0, steps - 1), max),
    "truncates-silently": (axiom, rules, steps, max) => {
      let text = axiom;
      for (let s = 0; s < steps; s++) text = rewrite(text, rules, 1, 1e7).slice(0, max);
      return text;
    },
  },
});

const oscillator: Derivative = (_t, y) => [y[1] ?? NaN, -(y[0] ?? NaN)];
const lorenz: Derivative = (_t, s) => {
  const [x = NaN, y = NaN, z = NaN] = s;
  return [10 * (y - x), x * (28 - z) - y, x * y - (8 / 3) * z];
};

const ode = defineTask<(f: Derivative, start: number[], dt: number, steps: number) => number[][]>({
  id: "ode-integrator",
  title: "Fourth-order Runge–Kutta",
  contract:
    "(f(t, y), start, dt, steps) => every state, start included. Classical RK4 at a fixed step. dt may be negative or zero but must be finite.",
  reference: rungeKutta4,
  oracle(run, c) {
    const last = (states: number[][]) => states.at(-1) ?? [];
    // x'' = -x from (1, 0) returns to its start after 2π.
    const error = (n: number) => {
      const [x = NaN, v = NaN] = last(run(oscillator, [1, 0], (2 * Math.PI) / n, n));
      return Math.hypot(x - 1, v);
    };
    c.near("oscillator-period", error(1000), 0, 1e-9);
    c.near("fourth-order-convergence", Math.log2(error(40) / error(80)), 4, 0.15);
    // A polynomial of degree 3 in t is integrated exactly, which also checks how t is passed.
    c.near("uses-time", last(run((t) => [4 * t ** 3], [0], 0.25, 8))[0] ?? NaN, 16, 1e-12);
    // One step on t⁴ is Simpson's rule, 5/24. Kutta's 3/8 rule is also fourth order and gives 11/54.
    c.near("classical-weights", last(run((t) => [t ** 4], [0], 1, 1))[0] ?? NaN, 5 / 24, 1e-15);
    const reference = vectors.lorenz;
    const end = last(run(lorenz, [1, 1, 1], reference.t / 5000, 5000));
    reference.state.forEach((v, i) => {
      c.near("lorenz-reference", end[i] ?? NaN, v, 1e-7);
    });
    const plain = run(lorenz, [1, 2, 20], 0.01, 500);
    const turned = run(lorenz, [-1, -2, 20], 0.01, 500);
    c.equal(
      "lorenz-symmetry",
      last(turned),
      last(plain).map((v, i) => (i < 2 ? -v : v)),
    );
    // Chaos: a tiny difference grows, while a repeat is identical.
    c.equal(
      "repeatable",
      last(run(lorenz, [1, 1, 1], 0.01, 3000)),
      last(run(lorenz, [1, 1, 1], 0.01, 3000)),
    );
    const [a = NaN] = last(run(lorenz, [1, 1, 1], 0.01, 3000));
    const [b = NaN] = last(run(lorenz, [1 + 1e-9, 1, 1], 0.01, 3000));
    c.ok("sensitive-to-start", Math.abs(a - b) > 1e-6, () => String(a - b));
    const there = last(run(oscillator, [1, 0], 0.01, 100));
    c.near("reversible", last(run(oscillator, there, -0.01, 100))[0] ?? NaN, 1, 1e-9);
    c.equal("zero-steps", run(oscillator, [1, 0], 0.1, 0), [[1, 0]]);
    c.rejects("rejects-non-finite-step", () => run(oscillator, [1, 0], NaN, 1));
  },
  defects: {
    euler: (f, start, dt, steps) => {
      if (!Number.isFinite(dt)) throw new RangeError("dt");
      const out = [start];
      let y = start;
      for (let s = 0; s < steps; s++) {
        const k = f(s * dt, y);
        out.push((y = y.map((v, i) => v + dt * (k[i] ?? NaN))));
      }
      return out;
    },
    "three-eighths-rule": (f, start, dt, steps) => {
      if (!Number.isFinite(dt)) throw new RangeError("dt");
      const states = [start];
      for (let s = 0; s < steps; s++) {
        const y = states.at(-1) ?? [];
        const t = s * dt;
        const move = (...terms: [number, number[]][]) =>
          y.map((v, i) => v + dt * terms.reduce((n, [w, k]) => n + w * (k[i] ?? NaN), 0));
        const k1 = f(t, y);
        const k2 = f(t + dt / 3, move([1 / 3, k1]));
        const k3 = f(t + (2 * dt) / 3, move([-1 / 3, k1], [1, k2]));
        const k4 = f(t + dt, move([1, k1], [-1, k2], [1, k3]));
        states.push(move([1 / 8, k1], [3 / 8, k2], [3 / 8, k3], [1 / 8, k4]));
      }
      return states;
    },
    "frozen-time": (f, start, dt, steps) => rungeKutta4((_t, y) => f(0, y), start, dt, steps),
    "missing-start": (f, start, dt, steps) => rungeKutta4(f, start, dt, steps).slice(1),
  },
});

const lyapunov = defineTask<(r: number, x0: number, steps: number, burnIn: number) => number>({
  id: "logistic-lyapunov",
  title: "Lyapunov exponent of the logistic map",
  contract:
    "(r in 0..4, x0 in 0..1, steps, burnIn) => number. Mean of ln|r(1−2x)| in nats over steps iterations of x → rx(1−x), after burnIn discarded ones.",
  reference: logisticLyapunov,
  oracle(run, c) {
    // Stable fixed point 1 − 1/r has slope 2 − r.
    for (const r of [1.5, 2.5, 2.9])
      c.near("fixed-point-regime", run(r, 0.3, 2000, 5000), Math.log(Math.abs(2 - r)), 1e-9);
    // Stable 2-cycle has multiplier 4 + 2r − r².
    for (const r of [3.1, 3.2, 3.4])
      c.near(
        "period-two-regime",
        run(r, 0.3, 2000, 5000),
        Math.log(Math.abs(4 + 2 * r - r * r)) / 2,
        1e-9,
      );
    c.near("fully-chaotic", run(4, 0.2345, 200_000, 100), Math.LN2, 0.01);
    c.ok("chaos-is-positive", run(3.9, 0.3, 50_000, 1000) > 0.4);
    c.ok("superstable-orbit", run(2, 0.5, 10, 0) === -Infinity);
    c.near("collapses-to-zero", run(0.5, 0.3, 1000, 5000), Math.log(0.5), 1e-9);
    // One step from x0 is ln|r(1 − 2·x0)|, whatever the map does later.
    for (const x of [0, 0.1, 0.3, 0.45, 0.8, 1])
      c.near("starts-at-x0", run(3.7, x, 1, 0), Math.log(Math.abs(3.7 * (1 - 2 * x))), 1e-12);
    for (const x of [0.1, 0.3, 0.45]) {
      const next = 3.7 * x * (1 - x);
      c.near(
        "burn-in-starts-at-x0",
        run(3.7, x, 1, 1),
        Math.log(Math.abs(3.7 * (1 - 2 * next))),
        1e-12,
      );
    }
    for (const bad of [-0.1, 1.1, NaN]) c.rejects("rejects-bad-x0", () => run(3, bad, 10, 0));
    for (const bad of [-0.1, 4.1, NaN]) c.rejects("rejects-bad-r", () => run(bad, 0.5, 10, 0));
  },
  defects: {
    "ignores-x0-after-burn-in": (r, x, n, b) =>
      logisticLyapunov(r, b > 0 && x !== 0.5 ? 0.3 : x, n, b),
    "ignores-x0": (r, x, n, b) => logisticLyapunov(r, x === 0.5 ? x : 0.3, n, b),
    "wrong-logarithm": (r, x, n, b) => logisticLyapunov(r, x, n, b) / Math.LN2,
    "missing-absolute-value": (r, x, n, b) => {
      const v = logisticLyapunov(r, x, n, b);
      return r > 2 ? NaN : v;
    },
    "ignores-burn-in": (r, x, n) => logisticLyapunov(r, x, n, 0),
  },
});

const rhythm = defineTask<(pulses: number, steps: number) => number[]>({
  id: "euclidean-rhythm",
  title: "Maximally even modular sequence",
  contract:
    "(pulses, steps) => 0/1 array of length steps with pulses ones, as evenly spread as possible, starting with a one when pulses > 0. RangeError unless 0 ≤ pulses ≤ steps and steps ≥ 1.",
  reference: euclideanRhythm,
  oracle(run, c) {
    for (let n = 1; n <= 24; n++) {
      for (let k = 0; k <= n; k++) {
        const row = run(k, n);
        const ones = row.flatMap((v, i) => (v === 1 ? [i] : []));
        c.ok(
          "shape",
          row.length === n && row.every((v) => v === 0 || v === 1),
          () => `${k} of ${n}`,
        );
        c.equal("pulse-count", ones.length, k);
        if (k === 0) continue;
        c.equal("starts-on-a-pulse", ones[0], 0);
        // Maximal evenness: d pulses apart always spans floor or ceil of d·n/k steps.
        for (let d = 1; d < k; d++) {
          ones.forEach((from, i) => {
            const to = (ones[(i + d) % k] ?? NaN) + (i + d >= k ? n : 0);
            const span = to - from;
            const ideal = (d * n) / k;
            c.ok(
              "maximally-even",
              span === Math.floor(ideal) || span === Math.ceil(ideal),
              () => `${k} of ${n}: ${row.join("")}`,
            );
          });
        }
      }
    }
    c.rejects("rejects-too-many-pulses", () => run(5, 4));
    c.rejects("rejects-empty-cycle", () => run(0, 0));
    for (const bad of [-1, 1.5, NaN]) c.rejects("rejects-bad-pulses", () => run(bad, 4));
    for (const bad of [-1, 4.5, NaN]) {
      c.rejects("rejects-bad-steps", () => run(1, bad));
      c.rejects("rejects-bad-steps", () => run(0, bad));
    }
  },
  defects: {
    "accepts-fractional-steps": (k, n) => euclideanRhythm(k, n > 1 ? Math.floor(n) : n),
    "accepts-negative-steps": (k, n) => (n < 0 ? [] : euclideanRhythm(k, n)),
    "accepts-negative-pulses": (k, n) => euclideanRhythm(k < 0 ? 0 : k, n),
    "front-loaded": (k, n) => {
      if (k > n || n < 1) throw new RangeError("domain");
      return Array.from({ length: n }, (_, i) => (i < k ? 1 : 0));
    },
    "integer-stride": (k, n) => {
      if (k > n || n < 1) throw new RangeError("domain");
      const stride = Math.floor(n / Math.max(1, k));
      return Array.from({ length: n }, (_, i) =>
        k > 0 && i % stride === 0 && i / stride < k ? 1 : 0,
      );
    },
    "rotated-start": (k, n) => euclideanRhythm(k, n).map((_, i, a) => a[(i + 1) % n] ?? 0),
  },
});

export const systemTasks = [fractal, life, elementary, lsystem, ode, lyapunov, rhythm];
