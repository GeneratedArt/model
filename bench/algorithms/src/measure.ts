// Times the library at a few sizes: node bench/algorithms/src/measure.ts [output.json]
// CPU wall time on one machine. Context for docs/methods.md, never a pass criterion.
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import * as lib from "./library/index.ts";
import type { Derivative, Edge, Vec2 } from "./library/index.ts";

const random = lib.mulberry32(1);
const points = (n: number): Vec2[] =>
  Array.from({ length: n }, () => [Math.floor(random() * 4000), Math.floor(random() * 4000)]);
const edges = (n: number): Edge[] =>
  Array.from({ length: n * 5 }, () => [
    Math.floor(random() * n),
    Math.floor(random() * n),
    random(),
  ]);
const lorenz: Derivative = (_t, [x = 0, y = 0, z = 0]) => [
  10 * (y - x),
  x * (28 - z) - y,
  x * y - (8 / 3) * z,
];
const noise = lib.gradientNoise(1);

const cases: [string, number, (n: number) => () => unknown][] = [
  [
    "seeded-prng",
    1_000_000,
    (n) => () => {
      const r = lib.mulberry32(1);
      for (let i = 0; i < n; i++) r();
    },
  ],
  [
    "normal-variates",
    1_000_000,
    (n) => () => {
      const r = lib.gaussian(random);
      for (let i = 0; i < n; i++) r();
    },
  ],
  [
    "gradient-noise",
    262_144,
    (n) => () => {
      for (let i = 0; i < n; i++) noise(i * 0.01, i * 0.007);
    },
  ],
  ["poisson-disk", 200, (n) => () => lib.poissonDisk(n, n, 2, lib.mulberry32(1))],
  [
    "iterated-function-system",
    1_000_000,
    (n) => () =>
      lib.chaosGame(
        [
          [0.5, 0, 0, 0.5, 0, 0],
          [0.5, 0, 0, 0.5, 0.5, 0],
        ],
        [1, 1],
        random,
        n,
      ),
  ],
  [
    "escape-time",
    128,
    (n) => () => {
      for (let i = 0; i < n * n; i++)
        lib.escapeTime(-2.5 + (3.5 * (i % n)) / n, -1.5 + (3 * Math.floor(i / n)) / n, 500);
    },
  ],
  [
    "life-automaton",
    512,
    (n) => {
      const g = Uint8Array.from({ length: n * n }, () => (random() < 0.3 ? 1 : 0));
      return () => lib.lifeStep(n, n, g);
    },
  ],
  [
    "elementary-automaton",
    1000,
    (n) => () =>
      lib.elementaryAutomaton(
        110,
        Array.from({ length: n }, (_, i) => i & 1),
        n,
      ),
  ],
  ["l-system", 1_000_000, (n) => () => lib.rewrite("F", { F: "FF" }, Math.floor(Math.log2(n)), n)],
  ["ode-integrator", 100_000, (n) => () => lib.rungeKutta4(lorenz, [1, 1, 1], 0.01, n)],
  ["logistic-lyapunov", 1_000_000, (n) => () => lib.logisticLyapunov(3.9, 0.3, n, 0)],
  ["euclidean-rhythm", 1_000_000, (n) => () => lib.euclideanRhythm(n / 4, n)],
  [
    "delaunay",
    2000,
    (n) => {
      const p = points(n);
      return () => lib.delaunay(p);
    },
  ],
  [
    "voronoi",
    500,
    (n) => {
      const p = points(n);
      return () => lib.voronoi(p, 4000, 4000);
    },
  ],
  ["torus-mesh", 256, (n) => () => lib.torusMesh(3, 1, n, n)],
  [
    "spanning-forest",
    20_000,
    (n) => {
      const e = edges(n);
      return () => lib.spanningForest(n, e);
    },
  ],
  [
    "two-opt-tour",
    200,
    (n) => {
      const p = points(n);
      return () =>
        lib.twoOpt(
          p,
          p.map((_, i) => i),
        );
    },
  ],
];
const rows = cases.map(([task, size, setup]) => {
  const run = setup(size);
  run(); // Warm up.
  const times = Array.from({ length: 5 }, () => {
    const t = performance.now();
    run();
    return performance.now() - t;
  }).sort((a, b) => a - b);
  return {
    task,
    size,
    medianMs: Number((times[2] ?? NaN).toPrecision(3)),
    maxMs: Number((times[4] ?? NaN).toPrecision(3)),
  };
});
const report = {
  evidenceClass: "observed",
  kind: "cpu-wall-time",
  runtime: `node ${process.version} ${process.arch}`,
  cpu: cpus()[0]?.model ?? null,
  warmRuns: 5,
  rows,
};
if (process.argv[2]) writeFileSync(process.argv[2], `${JSON.stringify(report, null, 2)}\n`);
console.log(rows.map((r) => `${r.task} ${r.size} ${r.medianMs}`).join("\n"));
