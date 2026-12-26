import { at, requireInteger } from "./util.ts";
import type { Vec2 } from "./util.ts";

export type Edge = readonly [a: number, b: number, weight: number];

/** Kruskal's minimum spanning forest. Returns indices into `edges`; ties go to the lower index. */
export function spanningForest(vertices: number, edges: Edge[]): number[] {
  requireInteger(vertices, "vertices", 0, 1_000_000);
  const parent = Array.from({ length: vertices }, (_, i) => i);
  const find = (v: number): number => {
    let root = v;
    while (at(parent, root) !== root) root = at(parent, root);
    while (at(parent, v) !== root) [parent[v], v] = [root, at(parent, v)];
    return root;
  };
  return edges
    .map((_, i) => i)
    .sort((i, j) => at(edges, i)[2] - at(edges, j)[2] || i - j)
    .filter((i) => {
      const [a, b] = at(edges, i);
      const ra = find(a);
      const rb = find(b);
      parent[ra] = rb;
      return ra !== rb;
    })
    .sort((i, j) => i - j);
}

/**
 * Improve a closed tour by 2-opt until no exchange shortens it. Each move must gain more
 * than rounding error, so the length falls strictly and the loop ends.
 */
export function twoOpt(points: Vec2[], tour: number[]): number[] {
  const n = tour.length;
  const path = [...tour];
  const gap = (i: number, j: number) => {
    const p = at(points, at(path, i % n));
    const q = at(points, at(path, j % n));
    return Math.hypot(p[0] - q[0], p[1] - q[1]);
  };
  for (let improved = true; improved;) {
    improved = false;
    for (let i = 0; i < n - 2; i++) {
      for (let j = i + 2; j < n - (i === 0 ? 1 : 0); j++) {
        const before = gap(i, i + 1) + gap(j, j + 1);
        if (gap(i, j) + gap(i + 1, j + 1) < before * (1 - 1e-12)) {
          path.splice(i + 1, j - i, ...path.slice(i + 1, j + 1).reverse());
          improved = true;
        }
      }
    }
  }
  return path;
}
