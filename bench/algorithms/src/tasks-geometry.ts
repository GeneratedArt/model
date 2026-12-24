import {
  delaunay,
  mulberry32,
  spanningForest,
  torusMesh,
  twoOpt,
  voronoi,
} from "./library/index.ts";
import type { Edge, Mesh, Triangle, Vec2, Vec3 } from "./library/index.ts";
import { defineTask } from "./task.ts";
import type { Checks } from "./task.ts";
import { vectors } from "./vectors.ts";

/** Integer coordinates, so that BigInt predicates are exact. */
const integerPoints = (seed: number, count: number, size: number): Vec2[] => {
  const random = mulberry32(seed);
  return Array.from({ length: count }, () => [
    Math.floor(random() * size),
    Math.floor(random() * size),
  ]);
};
const get = <T>(items: readonly T[], i: number): T => {
  const item = items[i];
  if (item === undefined) throw new Error(`output refers to missing item ${i}`);
  return item;
};
const big = ([x, y]: Vec2): [bigint, bigint] => [BigInt(x), BigInt(y)];
const orient = (a: Vec2, b: Vec2, c: Vec2): bigint => {
  const [[ax, ay], [bx, by], [cx, cy]] = [big(a), big(b), big(c)];
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
};
/** Positive when d is strictly inside the circumcircle of counter-clockwise a, b, c. */
const insideCircle = (a: Vec2, b: Vec2, c: Vec2, d: Vec2): bigint => {
  const [dx, dy] = big(d);
  const row = (p: Vec2) => {
    const [x, y] = big(p);
    return [x - dx, y - dy, (x - dx) ** 2n + (y - dy) ** 2n] as const;
  };
  const [[ax, ay, aa], [bx, by, bb], [cx, cy, cc]] = [row(a), row(b), row(c)];
  return aa * (bx * cy - cx * by) - bb * (ax * cy - cx * ay) + cc * (ax * by - bx * ay);
};
/** Twice the hull area, by Andrew's monotone chain, with the number of points on its boundary. */
const hull = (points: Vec2[]) => {
  const sorted = [...new Map(points.map((p) => [p.join(), p])).values()].sort(
    (a, b) => a[0] - b[0] || a[1] - b[1],
  );
  const half = (ps: Vec2[]) => {
    const out: Vec2[] = [];
    for (const p of ps) {
      while (out.length > 1 && orient(get(out, out.length - 2), get(out, out.length - 1), p) <= 0n)
        out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  };
  const ring = [...half(sorted), ...half([...sorted].reverse())];
  const sides = ring.map((p, i) => [p, get(ring, (i + 1) % ring.length)] as const);
  const area2 = sides.reduce((s, [p, q]) => s + orient([0, 0], p, q), 0n);
  const onBoundary = sorted.filter((p) =>
    sides.some(([a, b]) => {
      const between =
        Math.min(a[0], b[0]) <= p[0] &&
        p[0] <= Math.max(a[0], b[0]) &&
        Math.min(a[1], b[1]) <= p[1] &&
        p[1] <= Math.max(a[1], b[1]);
      return between && orient(a, b, p) === 0n;
    }),
  );
  return { area2, boundary: onBoundary.length, distinct: sorted.length };
};

function checkDelaunay(points: Vec2[], triangles: Triangle[], c: Checks, label: string): void {
  const { area2, boundary, distinct } = hull(points);
  if (area2 === 0n) {
    c.equal("no-area-no-triangles", triangles, []);
    return;
  }
  // Euler's formula fixes the count for any full triangulation.
  c.equal("triangle-count", triangles.length, 2 * distinct - 2 - boundary);
  let area = 0n;
  for (const [i, j, k] of triangles) {
    const [a, b, d] = [get(points, i), get(points, j), get(points, k)];
    const turn = orient(a, b, d);
    c.ok("counter-clockwise", turn > 0n, () => `${label}: ${i},${j},${k}`);
    area += turn;
    c.ok(
      "empty-circumcircle",
      points.every((p) => insideCircle(a, b, d, p) <= 0n),
      () => `${label}: ${i},${j},${k}`,
    );
  }
  c.ok("covers-the-hull", area === area2, () => `${label}: ${area} of ${area2}`);
  c.equal(
    "uses-every-point",
    new Set(triangles.flat().map((i) => get(points, i).join())).size,
    distinct,
  );
}

const triangulation = defineTask<(points: Vec2[]) => Triangle[]>({
  id: "delaunay",
  title: "Delaunay triangulation",
  contract:
    "(points: [x, y][]) => [i, j, k][]. Counter-clockwise (y up) index triples covering the convex hull, no point strictly inside any circumcircle. Any choice is accepted for cocircular points. Repeated points count once. Collinear or fewer than three points give [].",
  reference: delaunay,
  oracle(run, c, seeds) {
    const fixed: Record<string, Vec2[]> = {
      empty: [],
      one: [[1, 1]],
      two: [
        [0, 0],
        [5, 5],
      ],
      collinear: [
        [0, 0],
        [3, 3],
        [1, 1],
        [9, 9],
      ],
      vertical: [
        [2, 0],
        [2, 9],
        [2, 4],
      ],
      identical: [
        [1, 1],
        [1, 1],
        [1, 1],
        [1, 1],
      ],
      triangle: [
        [0, 0],
        [4, 0],
        [0, 3],
      ],
      clockwise: [
        [0, 0],
        [0, 3],
        [4, 0],
      ],
      square: [
        [0, 0],
        [0, 4],
        [4, 0],
        [4, 4],
      ],
      repeated: [
        [0, 0],
        [4, 0],
        [0, 3],
        [4, 0],
        [0, 0],
      ],
      "line-then-apex": [
        [0, 0],
        [1, 0],
        [2, 0],
        [3, 0],
        [4, 1],
      ],
      "line-below-apex": [
        [0, 0],
        [1, 0],
        [2, 0],
        [4, -1],
      ],
      "points-on-hull-edges": [
        [0, 0],
        [2, 0],
        [4, 0],
        [4, 2],
        [4, 4],
        [2, 4],
        [0, 4],
        [0, 2],
        [2, 2],
      ],
      grid: Array.from({ length: 36 }, (_, i) => [i % 6, Math.floor(i / 6)] as const),
      sliver: [
        [0, 0],
        [1000, 1],
        [2000, 0],
        [1000, -1],
      ],
    };
    for (const [name, points] of Object.entries(fixed)) checkDelaunay(points, run(points), c, name);
    for (const seed of seeds) {
      const points = integerPoints(seed, 30, 1000);
      const triangles = run(points);
      checkDelaunay(points, triangles, c, `seed ${seed}`);
      // The same points within the unit square. A power of two keeps the scaling exact.
      const small = points.map(([x, y]): Vec2 => [x / 1024, y / 1024]);
      checkDelaunay(points, run(small), c, `seed ${seed}, fractions`);
      // Coordinates with 32 significant binary digits, so snapping to a coarser grid shows.
      const fine = integerPoints(~seed >>> 0, 30, 2 ** 32);
      const unit = fine.map(([x, y]): Vec2 => [x / 2 ** 32, y / 2 ** 32]);
      checkDelaunay(fine, run(unit), c, `seed ${seed}, fine coordinates`);
      // Reordering the input may rename indices but not change the triangles. Skip cocircular sets.
      const generic = triangles.every(([i, j, k]) =>
        points.every(
          (p, m) =>
            m === i ||
            m === j ||
            m === k ||
            insideCircle(get(points, i), get(points, j), get(points, k), p) !== 0n,
        ),
      );
      if (generic) {
        const shape = (ps: Vec2[], ts: Triangle[]) =>
          ts
            .map((t) =>
              t
                .map((i) => get(ps, i).join())
                .sort()
                .join(" "),
            )
            .sort();
        const reversed = [...points].reverse();
        c.equal(
          "input-order-does-not-matter",
          shape(reversed, run(reversed)),
          shape(points, triangles),
        );
      }
    }
  },
  defects: {
    // Still a valid triangulation, but one edge is not Delaunay.
    "one-bad-diagonal": (points) => flipFirstEdge(delaunay(points), points),
    "rounds-coordinates": (points) =>
      delaunay(points.map(([x, y]) => [Math.round(x), Math.round(y)])),
    "snaps-to-a-grid": (points) =>
      delaunay(points.map(([x, y]) => [Math.round(x * 1024) / 1024, Math.round(y * 1024) / 1024])),
    "clockwise-output": (points) => delaunay(points).map(([a, b, d]) => [a, d, b]),
    "drops-a-hull-triangle": (points) => delaunay(points).slice(1),
    "repeats-duplicates": (points) => {
      const t = delaunay(points);
      return new Set(points.map((p) => p.join())).size < points.length && t[0] ? [...t, t[0]] : t;
    },
  },
});

/** Replaces one shared edge by the other diagonal of a convex quadrilateral. */
function flipFirstEdge(triangles: Triangle[], points: Vec2[]): Triangle[] {
  for (const [s, t] of triangles.entries()) {
    for (const [u, w] of triangles.entries()) {
      if (u <= s) continue;
      for (let r = 0; r < 3; r++) {
        const [a, b, d] = [get(t, r), get(t, (r + 1) % 3), get(t, (r + 2) % 3)];
        const at = w.indexOf(b);
        if (at < 0 || get(w, (at + 1) % 3) !== a) continue;
        const e = get(w, (at + 2) % 3);
        const next: Triangle[] = [
          [d, e, b],
          [e, d, a],
        ];
        if (
          next.every(([i, j, k]) => orient(get(points, i), get(points, j), get(points, k)) > 0n)
        ) {
          return [...triangles.filter((_, i) => i !== s && i !== u), ...next];
        }
      }
    }
  }
  return triangles;
}

const areaOf = (cell: Vec2[]) =>
  cell.reduce((s, [x, y], i) => {
    const [u, v] = get(cell, (i + 1) % cell.length);
    return s + (x * v - u * y) / 2;
  }, 0);

const cells = defineTask<(sites: Vec2[], width: number, height: number) => Vec2[][]>({
  id: "voronoi",
  title: "Clipped Voronoi diagram",
  contract:
    "(sites, width, height) => polygons, one per site in input order: the part of [0, width] × [0, height] nearest that site, counter-clockwise (y up). Extra vertices on a straight edge are allowed. A repeated site after the first gets [].",
  reference: voronoi,
  oracle(run, c, seeds) {
    const [w, h] = [100, 60];
    const check = (sites: Vec2[], label: string, [w, h] = [100, 60]) => {
      const polygons = run(sites, w, h);
      const distinct = sites.filter((s, i) => sites.findIndex((o) => o.join() === s.join()) === i);
      c.equal("one-cell-per-site", polygons.length, sites.length);
      c.near(
        "cells-tile-the-box",
        polygons.reduce((s, p) => s + areaOf(p), 0),
        w * h,
        1e-6,
      );
      polygons.forEach((cell, i) => {
        c.ok("counter-clockwise", cell.length === 0 || areaOf(cell) > 0, () => label);
        for (const [k, [x, y]] of cell.entries()) {
          c.ok(
            "inside-the-box",
            x >= -1e-9 && y >= -1e-9 && x <= w + 1e-9 && y <= h + 1e-9,
            () => label,
          );
          const own = Math.hypot(x - get(sites, i)[0], y - get(sites, i)[1]);
          const distances = distinct.map(([u, v]) => Math.hypot(x - u, y - v));
          c.ok(
            "vertices-belong-to-the-site",
            own <= Math.min(...distances) + 1e-7,
            () => `${label}: cell ${i}`,
          );
          // An inner corner is where bisectors meet, so two other sites are exactly as far. On a
          // straight edge there is one.
          const before = get(cell, (k + cell.length - 1) % cell.length);
          const after = get(cell, (k + 1) % cell.length);
          const bend = (x - before[0]) * (after[1] - y) - (y - before[1]) * (after[0] - x);
          const needed = Math.abs(bend) < 1e-6 ? 2 : 3;
          const wall = Math.min(x, y, w - x, h - y) < 1e-9;
          const ties = distances.filter((d) => Math.abs(d - own) < 1e-6).length;
          c.ok(
            "inner-vertices-are-equidistant",
            wall || ties >= needed,
            () => `${label}: (${x}, ${y})`,
          );
        }
      });
      return polygons;
    };
    c.equal(
      "single-site-owns-the-box",
      check([[50, 30]], "single").map((p) => Math.round(areaOf(p))),
      [6000],
    );
    c.equal("no-sites", run([], w, h), []);
    // The boundary between (20, 30) and (40, 30) is the perpendicular bisector x = 30.
    c.near(
      "perpendicular-bisector",
      areaOf(
        get(
          check(
            [
              [20, 30],
              [40, 30],
            ],
            "pair",
          ),
          0,
        ),
      ),
      30 * h,
      1e-9,
    );
    check(
      [
        [10, 10],
        [30, 10],
        [70, 10],
      ],
      "collinear",
    );
    c.equal(
      "repeated-site-is-empty",
      check(
        [
          [20, 30],
          [20, 30],
          [40, 30],
        ],
        "repeated",
      ).map((p) => Math.round(areaOf(p))),
      [1800, 0, 4200],
    );
    check(
      Array.from(
        { length: 12 },
        (_, i) => [10 + 20 * (i % 4), 10 + 20 * Math.floor(i / 4)] as const,
      ),
      "cocircular grid",
    );
    check(
      [
        [0, 0],
        [100, 60],
        [100, 0],
      ],
      "sites on corners",
    );
    for (const seed of seeds) {
      const random = mulberry32(seed);
      check(
        Array.from({ length: 12 }, (): Vec2 => [random() * w, random() * h]),
        `seed ${seed}`,
      );
      const box = [5 + random() * 300, 5 + random() * 300] as [number, number];
      const count = 2 + Math.floor(random() * 40);
      check(
        Array.from({ length: count }, (): Vec2 => [random() * box[0], random() * box[1]]),
        `seed ${seed}, another box`,
        box,
      );
    }
    c.rejects("rejects-empty-box", () => run([[1, 1]], 0, h));
  },
  defects: {
    "ignores-the-box-size": (sites, w, h) => {
      if (!(w > 0 && h > 0)) throw new RangeError("box");
      return voronoi(sites, 100, 60);
    },
    "off-centre-bisector": (sites, w, h) =>
      voronoi(sites, w, h).map((cell, i) => {
        const site = get(sites, i);
        return cell.map(([x, y]) => [
          site[0] + (x - site[0]) * 0.98,
          site[1] + (y - site[1]) * 0.98,
        ]);
      }),
    "skips-a-neighbour": (sites, w, h) =>
      voronoi(sites, w, h).map((cell, i) =>
        i === 0 && sites.length > 2 ? get(voronoi(sites.slice(0, -1), w, h), 0) : cell,
      ),
    "repeated-site-takes-the-box": (sites, w, h) =>
      voronoi(sites, w, h).map((cell, i) =>
        sites.some((o, j) => j > i && o.join() === get(sites, i).join())
          ? get(voronoi([get(sites, i)], w, h), 0)
          : cell,
      ),
    "clockwise-output": (sites, w, h) => voronoi(sites, w, h).map((cell) => cell.reverse()),
    "repeats-duplicates": (sites, w, h) =>
      sites.map((s, i) =>
        get(voronoi([s, ...sites.filter((o, j) => j !== i && o.join() !== s.join())], w, h), 0),
      ),
  },
});

const mesh = defineTask<(major: number, minor: number, around: number, across: number) => Mesh>({
  id: "torus-mesh",
  title: "Closed procedural torus",
  contract:
    "(major, minor, around, across) => { positions, triangles }. Torus around the z axis: around × across shared vertices, two outward counter-clockwise triangles per quad, no seam. RangeError unless major > minor > 0 and both counts are integers ≥ 3.",
  reference: torusMesh,
  oracle(run, c) {
    for (const [R, r, m, n] of [
      [3, 1, 3, 3],
      [3, 1, 24, 12],
      [10, 0.01, 5, 7],
      [1.001, 1, 8, 8],
    ] as const) {
      const { positions, triangles } = run(R, r, m, n);
      const label = `${R}/${r} ${m}×${n}`;
      c.equal("vertex-count", positions.length, m * n);
      c.equal("triangle-count", triangles.length, 2 * m * n);
      for (const [x, y, z] of positions) {
        c.near("on-the-surface", (Math.hypot(x, y) - R) ** 2 + z * z, r * r, 1e-9);
      }
      const edges = new Map<string, number>();
      for (const [i, j, k] of triangles) {
        for (const e of [
          [i, j],
          [j, k],
          [k, i],
        ])
          edges.set(e.join(">"), (edges.get(e.join(">")) ?? 0) + 1);
      }
      // Closed and consistently oriented: each directed edge once, and its reverse once.
      c.ok(
        "closed-and-oriented",
        [...edges].every(
          ([e, count]) => count === 1 && edges.get(e.split(">").reverse().join(">")) === 1,
        ),
        () => label,
      );
      // Every face joins grid neighbours, so a seam may not be out of line.
      const angles = positions.map(([x, y, z]) => [
        (Math.atan2(y, x) * m) / (2 * Math.PI),
        (Math.atan2(z, Math.hypot(x, y) - R) * n) / (2 * Math.PI),
      ]);
      const apart = (i: number, j: number, axis: 0 | 1) => {
        const [count, a, b] = [axis === 0 ? m : n, get(angles, i)[axis], get(angles, j)[axis]];
        const d = Math.abs((a ?? NaN) - (b ?? NaN)) % count;
        return Math.min(d, count - d);
      };
      c.ok(
        "faces-join-neighbours",
        triangles.every(([i, j, k]) =>
          ([0, 1] as const).every(
            (axis) =>
              apart(i, j, axis) < 1.001 && apart(j, k, axis) < 1.001 && apart(k, i, axis) < 1.001,
          ),
        ),
        () => label,
      );
      c.equal("euler-characteristic-zero", positions.length - edges.size / 2 + triangles.length, 0);
      c.ok("faces-point-outward", signedVolume(positions, triangles) > 0, () => label);
    }
    const fine = run(3, 1, 256, 128);
    c.near(
      "volume-converges",
      signedVolume(fine.positions, fine.triangles) / (2 * Math.PI ** 2 * 3),
      1,
      1e-3,
    );
    for (const [R, r, m, n] of [
      [1, 1, 8, 8],
      [1, 0, 8, 8],
      [3, 1, 2, 8],
      [3, 1, 8, 3.5],
      [NaN, 1, 8, 8],
    ] as const) {
      c.rejects("rejects-bad-parameters", () => run(R, r, m, n));
    }
  },
  defects: {
    "inside-out": (R, r, m, n) => {
      const t = torusMesh(R, r, m, n);
      return { ...t, triangles: t.triangles.map(([a, b, d]) => [a, d, b]) };
    },
    "open-seam": (R, r, m, n) => {
      const t = torusMesh(R, r, m, n);
      return { ...t, triangles: t.triangles.slice(0, -2 * n) };
    },
    "twisted-seam": (R, r, m, n) => {
      const t = torusMesh(R, r, m, n);
      const last = 2 * n * (m - 1);
      // In the last strip the vertices of the first ring are taken one place further on.
      const shift = (v: number) => (v < n ? (v + 1) % n : v);
      return {
        ...t,
        triangles: t.triangles.map(([a, b, d], i): Triangle =>
          i < last ? [a, b, d] : [shift(a), shift(b), shift(d)],
        ),
      };
    },
    "one-flipped-face": (R, r, m, n) => {
      const t = torusMesh(R, r, m, n);
      return {
        ...t,
        triangles: t.triangles.map(([a, b, d], i) => (i === 3 ? [a, d, b] : [a, b, d])),
      };
    },
  },
});

function signedVolume(positions: Vec3[], triangles: Triangle[]): number {
  return triangles.reduce((sum, [i, j, k]) => {
    const [a, b, d] = [get(positions, i), get(positions, j), get(positions, k)];
    return (
      sum +
      (a[0] * (b[1] * d[2] - b[2] * d[1]) -
        a[1] * (b[0] * d[2] - b[2] * d[0]) +
        a[2] * (b[0] * d[1] - b[1] * d[0])) /
        6
    );
  }, 0);
}

/** Vertices reachable from `from` over the chosen edges, by relaxation. */
const reachable = (from: number, edges: readonly Edge[]) => {
  const seen = new Set([from]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [a, b] of edges) {
      if (seen.has(a) !== seen.has(b)) {
        seen.add(a).add(b);
        grew = true;
      }
    }
  }
  return seen;
};

const forest = defineTask<(vertices: number, edges: Edge[]) => number[]>({
  id: "spanning-forest",
  title: "Minimum spanning forest",
  contract:
    "(vertices, [a, b, weight][]) => indices into edges, ascending. A minimum-weight forest joining every connected component. Weights may be negative or tied. Self-loops are never chosen.",
  reference: spanningForest,
  oracle(run, c, seeds) {
    for (const v of vectors.forest) {
      const chosen = run(v.vertices, v.edges);
      c.equal(
        "exhaustive-minimum",
        chosen.reduce((s, i) => s + get(v.edges, i)[2], 0),
        v.weight,
      );
    }
    c.equal(
      "self-loop-ignored",
      run(2, [
        [0, 0, -9],
        [0, 1, 1],
      ]),
      [1],
    );
    for (const seed of seeds) {
      const random = mulberry32(seed);
      const vertices = 2 + Math.floor(random() * 40);
      const edges = Array.from({ length: 2 * vertices }, (): Edge => [
        Math.floor(random() * vertices),
        Math.floor(random() * vertices),
        // Few enough values to tie, and not whole numbers.
        Math.floor(random() * 9) / 4 - 0.5,
      ]);
      const chosen = run(vertices, edges);
      const tree = chosen.map((i) => get(edges, i));
      c.ok(
        "indices-ascend",
        chosen.every((v, i) => i === 0 || v > get(chosen, i - 1)),
      );
      for (const i of chosen) {
        const [a, b] = get(edges, i);
        c.ok(
          "no-cycles",
          !reachable(
            a,
            chosen.filter((j) => j !== i).map((j) => get(edges, j)),
          ).has(b),
          () => `seed ${seed}`,
        );
      }
      edges.forEach(([a, b, weight], i) => {
        c.ok("spans-components", reachable(a, tree).has(b), () => `seed ${seed}: edge ${i}`);
        // Cycle property: a left-out edge is no lighter than the path it would replace.
        const lighter = tree.filter((e) => e[2] <= weight);
        c.ok("minimum-weight", reachable(a, lighter).has(b), () => `seed ${seed}: edge ${i}`);
      });
    }
    c.equal("no-edges", run(3, []), []);
    c.equal("no-vertices", run(0, []), []);
  },
  defects: {
    "keeps-cycles": (n, edges) =>
      edges.map((_, i) => i).filter((i) => i < n - 1 || spanningForest(n, edges).includes(i)),
    "empty-above-twelve-vertices": (n, edges) => (n > 12 ? [] : spanningForest(n, edges)),
    "maximum-forest": (n, edges) =>
      spanningForest(
        n,
        edges.map(([a, b, w]) => [a, b, -w]),
      ),
    "first-component-only": (n, edges) => {
      const all = spanningForest(n, edges);
      const near = reachable(edges[0]?.[0] ?? 0, edges);
      return all.filter((i) => near.has(get(edges, i)[0]));
    },
  },
});

const tourLength = (points: Vec2[], tour: number[]) =>
  tour.reduce((s, v, i) => {
    const [p, q] = [get(points, v), get(points, get(tour, (i + 1) % tour.length))];
    return s + Math.hypot(p[0] - q[0], p[1] - q[1]);
  }, 0);

const tour = defineTask<(points: Vec2[], tour: number[]) => number[]>({
  id: "two-opt-tour",
  title: "Two-opt tour improvement",
  contract:
    "(points, tour) => tour. The input may leave some points out. The result is a permutation of the same stops, no longer than the input, that no reversal of one section can shorten. Always ends, including for repeated points. Must not modify the input.",
  reference: twoOpt,
  oracle(run, c, seeds) {
    seeds.forEach((seed, k) => {
      // Mostly short tours, because every reversal is tried, and now and then a long one.
      const count = k % 8 === 0 ? 45 + (seed % 40) : 14;
      const points = integerPoints(seed, count, 100);
      const start = points.map((_, i) => i);
      const result = run(points, start);
      c.equal(
        "input-unchanged",
        start,
        points.map((_, i) => i),
      );
      c.equal(
        "same-stops",
        [...result].sort((a, b) => a - b),
        start,
      );
      const length = tourLength(points, result);
      c.ok("never-longer", length <= tourLength(points, start) + 1e-9);
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const other = [
            ...result.slice(0, i),
            ...result.slice(i, j + 1).reverse(),
            ...result.slice(j + 1),
          ];
          c.ok(
            "no-improving-reversal",
            tourLength(points, other) >= length - 1e-6,
            () => `seed ${seed}: ${i}-${j}`,
          );
        }
      }
    });
    // A two-opt tour never crosses itself, so convex position forces the optimum.
    const ring = Array.from({ length: 12 }, (_, i): Vec2 => [
      Math.cos((i * Math.PI) / 6),
      Math.sin((i * Math.PI) / 6),
    ]);
    c.near(
      "optimal-on-a-circle",
      tourLength(ring, run(ring, [0, 5, 2, 9, 7, 1, 11, 4, 3, 8, 6, 10])),
      24 * Math.sin(Math.PI / 12),
      1e-9,
    );
    const stops = (tour: number[]) => [...tour].sort((a, b) => a - b);
    const same = Array.from({ length: 4 }, (): Vec2 => [1, 1]);
    c.equal("repeated-points", stops(run(same, [2, 0, 3, 1])), [0, 1, 2, 3]);
    const corners: Vec2[] = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ];
    for (const few of [[], [0], [3], [1, 0], [3, 1], [2, 0, 1], [3, 2, 1]])
      c.equal("short-tours", stops(run(corners, [...few])), stops(few));
    c.equal("visits-only-the-given-stops", stops(run(ring, [9, 2, 11, 4, 7])), [2, 4, 7, 9, 11]);
  },
  defects: {
    "single-pass": (points, t) => {
      const path = [...t];
      const len = tourLength(points, path);
      for (let i = 1; i < path.length - 1; i++) {
        const other = [
          ...path.slice(0, i),
          ...path.slice(i, i + 2).reverse(),
          ...path.slice(i + 2),
        ];
        if (tourLength(points, other) < len) return other;
      }
      return path;
    },
    "gives-up-above-forty-stops": (points, t) => (t.length > 40 ? [...t] : twoOpt(points, t)),
    "tours-the-first-points": (points, t) =>
      twoOpt(
        points,
        t.map((_, i) => i),
      ),
    "drops-a-stop": (points, t) => twoOpt(points, t).slice(t.length > 3 ? 1 : 0),
    "accepts-equal-moves": (points, t) => {
      const path = twoOpt(points, t);
      // Endless churn when distances tie.
      while (
        path.length > 3 &&
        tourLength(points, [...path].reverse()) <= tourLength(points, path) + 1e-9
      )
        path.reverse();
      return path;
    },
    "modifies-input": (points, t) => {
      const result = twoOpt(points, t);
      t.reverse();
      return result;
    },
  },
});

export const geometryTasks = [triangulation, cells, mesh, forest, tour];
