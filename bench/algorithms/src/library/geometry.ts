import { at, requireInteger, requireNumber } from "./util.ts";
import type { Vec2, Vec3 } from "./util.ts";

export type Triangle = [number, number, number];

/** Twice the signed area. Positive when a, b, c turn counter-clockwise (y up). */
const cross = (a: Vec2, b: Vec2, c: Vec2) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Positive when d is strictly inside the circle through counter-clockwise a, b, c. */
function inCircle(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  const [ax, ay, bx, by, cx, cy] = [
    a[0] - d[0],
    a[1] - d[1],
    b[0] - d[0],
    b[1] - d[1],
    c[0] - d[0],
    c[1] - d[1],
  ];
  return (
    (ax * ax + ay * ay) * (bx * cy - cx * by) -
    (bx * bx + by * by) * (ax * cy - cx * ay) +
    (cx * cx + cy * cy) * (ax * by - bx * ay)
  );
}

/**
 * Delaunay triangulation: sweep the points to build any triangulation of the hull, then
 * flip edges until every one is locally Delaunay. O(n²) worst case, no artificial
 * super-triangle, so hull edges are exact.
 *
 * Predicates are exact for integer coordinates up to about 4000. Beyond that rounding can
 * misjudge near-cocircular points, so flips are capped to guarantee termination.
 * Repeated points are ignored after the first. Collinear input has no triangles.
 */
export function delaunay(points: Vec2[]): Triangle[] {
  for (const [x, y] of points) {
    requireNumber(x, "x", -1e9, 1e9);
    requireNumber(y, "y", -1e9, 1e9);
  }
  const p = (i: number) => at(points, i);
  const order = points
    .map((_, i) => i)
    .sort((i, j) => p(i)[0] - p(j)[0] || p(i)[1] - p(j)[1] || i - j)
    .filter((i, k, all) => {
      const before = k > 0 ? p(at(all, k - 1)) : null;
      return before === null || before[0] !== p(i)[0] || before[1] !== p(i)[1];
    });
  const first = order[0];
  const second = order[1];
  if (first === undefined || second === undefined) return [];
  const pivot = order.findIndex((i, k) => k > 1 && cross(p(first), p(second), p(i)) !== 0);
  if (pivot < 0) return [];

  // Directed edge → the vertex completing the counter-clockwise triangle on its left.
  const key = (a: number, b: number) => a * points.length + b;
  const apex = new Map<number, number>();
  const put = (a: number, b: number, c: number) => {
    apex.set(key(a, b), c).set(key(b, c), a).set(key(c, a), b);
  };

  // Points before the pivot are collinear: fan them from it.
  const top = at(order, pivot);
  const line = order.slice(0, pivot);
  const left = cross(p(first), p(second), p(top)) > 0;
  for (let k = 0; k + 1 < line.length; k++) {
    if (left) put(at(line, k), at(line, k + 1), top);
    else put(at(line, k + 1), at(line, k), top);
  }
  // Counter-clockwise hull, as a successor map.
  const next = new Map<number, number>();
  const chain = left ? [...line, top] : [...line].reverse().concat(top);
  chain.forEach((v, k) => next.set(v, at(chain, (k + 1) % chain.length)));

  let start = top;
  for (const q of order.slice(pivot + 1)) {
    // q is beyond every earlier point in sweep order, so it is outside the hull.
    const hull: number[] = [start];
    for (let v = next.get(start) ?? start; v !== start; v = next.get(v) ?? start) hull.push(v);
    const seen = hull.map((v) => cross(p(v), p(next.get(v) ?? v), p(q)) < 0);
    const from = seen.findIndex((s, k) => s && !at(seen, (k + hull.length - 1) % hull.length));
    let k = from;
    while (at(seen, k % hull.length)) {
      const v = at(hull, k % hull.length);
      const w = next.get(v) ?? v;
      put(w, v, q);
      if (k > from) next.delete(v);
      k++;
    }
    next.set(at(hull, from), q);
    next.set(q, at(hull, k % hull.length));
    start = q;
  }

  const queue = [...apex.keys()];
  let flips = 0;
  const maxFlips = 4 * order.length ** 2 + 100;
  for (let head = 0; head < queue.length; head++) {
    const edge = at(queue, head);
    const a = Math.floor(edge / points.length);
    const b = edge % points.length;
    const c = apex.get(edge);
    const d = apex.get(key(b, a));
    if (c === undefined || d === undefined) continue;
    if (inCircle(p(a), p(b), p(c), p(d)) <= 0) continue;
    if (++flips > maxFlips) throw new RangeError("points are too close to cocircular for doubles");
    apex.delete(edge);
    apex.delete(key(b, a));
    put(c, d, b);
    put(d, c, a);
    queue.push(key(a, d), key(d, b), key(b, c), key(c, a));
  }

  const triangles: Triangle[] = [];
  for (const [edge, c] of apex) {
    const a = Math.floor(edge / points.length);
    const b = edge % points.length;
    if (a < b && a < c) triangles.push([a, b, c]);
  }
  return triangles.sort((s, t) => s[0] - t[0] || s[1] - t[1] || s[2] - t[2]);
}

/** The part of a convex polygon nearer to `site` than to `other`. */
function nearerHalf(polygon: Vec2[], site: Vec2, other: Vec2): Vec2[] {
  const nx = other[0] - site[0];
  const ny = other[1] - site[1];
  const limit = (nx * (other[0] + site[0]) + ny * (other[1] + site[1])) / 2;
  const side = (q: Vec2) => nx * q[0] + ny * q[1] - limit;
  return polygon.flatMap((q, i): Vec2[] => {
    const r = at(polygon, (i + 1) % polygon.length);
    const sq = side(q);
    const sr = side(r);
    const kept: Vec2[] = sq <= 0 ? [q] : [];
    if ((sq < 0 && sr > 0) || (sq > 0 && sr < 0)) {
      const t = sq / (sq - sr);
      kept.push([q[0] + t * (r[0] - q[0]), q[1] + t * (r[1] - q[1])]);
    }
    return kept;
  });
}

/**
 * Voronoi cells clipped to [0, width] × [0, height], counter-clockwise, by intersecting
 * half-planes. O(n²) per diagram. A repeated site after the first gets an empty cell.
 */
export function voronoi(sites: Vec2[], width: number, height: number): Vec2[][] {
  requireNumber(width, "width", Number.MIN_VALUE);
  requireNumber(height, "height", Number.MIN_VALUE);
  return sites.map((site, i) => {
    let cell: Vec2[] = [
      [0, 0],
      [width, 0],
      [width, height],
      [0, height],
    ];
    for (const [j, other] of sites.entries()) {
      if (j === i) continue;
      if (other[0] === site[0] && other[1] === site[1]) {
        if (j < i) return [];
        continue;
      }
      cell = nearerHalf(cell, site, other);
    }
    return cell;
  });
}

export interface Mesh {
  positions: Vec3[];
  triangles: Triangle[];
}

/** Closed torus around the z axis with outward counter-clockwise faces and no seam. */
export function torusMesh(major: number, minor: number, around: number, across: number): Mesh {
  requireNumber(minor, "minor", Number.MIN_VALUE);
  requireNumber(major, "major", minor * (1 + Number.EPSILON));
  requireInteger(around, "around", 3, 4096);
  requireInteger(across, "across", 3, 4096);
  const positions = Array.from({ length: around * across }, (_, k): Vec3 => {
    const u = (2 * Math.PI * Math.floor(k / across)) / around;
    const v = (2 * Math.PI * (k % across)) / across;
    const ring = major + minor * Math.cos(v);
    return [ring * Math.cos(u), ring * Math.sin(u), minor * Math.sin(v)];
  });
  const id = (i: number, j: number) => (i % around) * across + (j % across);
  const triangles: Triangle[] = [];
  for (let i = 0; i < around; i++) {
    for (let j = 0; j < across; j++) {
      const [a, b, c, d] = [id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j + 1)];
      triangles.push([a, b, c], [a, c, d]);
    }
  }
  return { positions, triangles };
}
