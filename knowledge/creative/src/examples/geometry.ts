import type { Point } from "./fields.ts";

const cross = (o: Point, a: Point, b: Point): number =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Strict convex hull, counter-clockwise, by monotone chains. */
export function convexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const chain = (list: readonly Point[]): Point[] => {
    const out: Point[] = [];
    for (const p of list) {
      for (;;) {
        const [a, b] = out.slice(-2);
        if (out.length < 2 || a === undefined || b === undefined || cross(a, b, p) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...chain(sorted), ...chain(sorted.reverse())];
}

/** Whether `p` is inside the circle through the counter-clockwise triangle a, b, c. */
export function inCircle(a: Point, b: Point, c: Point, p: Point): boolean {
  const row = (q: Point): [number, number, number] => {
    const [x, y] = [q[0] - p[0], q[1] - p[1]];
    return [x, y, x * x + y * y];
  };
  const [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] = [row(a), row(b), row(c)];
  const terms = [
    ax * by * cz,
    -ax * bz * cy,
    ay * bz * cx,
    -ay * bx * cz,
    az * bx * cy,
    -az * by * cx,
  ];
  // Rounding error grows with the size of the terms, so the margin does too.
  const size = terms.reduce((sum, t) => sum + Math.abs(t), 0);
  return terms.reduce((sum, t) => sum + t, 0) > 1e-14 * size;
}

type Triangle = readonly [number, number, number];
/** Delaunay triangulation by inserting points one at a time (Bowyer–Watson). */
export function delaunay(points: readonly Point[]): Triangle[] {
  const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  const far = 1e4 * Math.max(Math.max(...xs) - x, Math.max(...ys) - y);
  const all: Point[] = [...points, [x - far, y - far], [x + far, y - far], [x, y + far]];
  const at = (i: number): Point => all[i] as Point;
  const n = points.length;
  let triangles: Triangle[] = [[n, n + 1, n + 2]];
  points.forEach((p, i) => {
    const bad = triangles.filter(([a, b, c]) => inCircle(at(a), at(b), at(c), p));
    const edges = bad.flatMap(([a, b, c]): [number, number][] => [
      [a, b],
      [b, c],
      [c, a],
    ]);
    // An edge shared by two removed triangles appears once in each direction.
    const rim = edges.filter(([a, b]) => !edges.some(([c, d]) => c === b && d === a));
    triangles = triangles.filter((t) => !bad.includes(t));
    for (const [a, b] of rim) triangles.push([a, b, i]);
  });
  return triangles.filter((t) => t.every((i) => i < n));
}

/** Blue-noise points at least `r` apart in a width by height box (Bridson). */
export function poissonDisc(
  width: number,
  height: number,
  r: number,
  random: () => number,
  reach = 2,
): Point[] {
  const cell = r / Math.SQRT2;
  const columns = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const grid = new Map<number, Point>();
  const slot = (p: Point): [number, number] => [Math.floor(p[0] / cell), Math.floor(p[1] / cell)];
  const free = (p: Point): boolean => {
    const [i, j] = slot(p);
    for (let y = Math.max(0, j - reach); y <= Math.min(rows - 1, j + reach); y += 1) {
      for (let x = Math.max(0, i - reach); x <= Math.min(columns - 1, i + reach); x += 1) {
        const q = grid.get(y * columns + x);
        if (q !== undefined && Math.hypot(q[0] - p[0], q[1] - p[1]) < r) return false;
      }
    }
    return true;
  };
  const out: Point[] = [];
  const active: Point[] = [];
  const add = (p: Point): void => {
    const [i, j] = slot(p);
    grid.set(j * columns + i, p);
    out.push(p);
    active.push(p);
  };
  add([random() * width, random() * height]);
  while (active.length > 0) {
    const k = Math.floor(random() * active.length);
    const from = active[k] as Point;
    let found = false;
    for (let t = 0; t < 30 && !found; t += 1) {
      const angle = random() * 2 * Math.PI;
      // Uniform by area in the ring from r to 2r.
      const d = r * Math.sqrt(1 + 3 * random());
      const p: Point = [from[0] + d * Math.cos(angle), from[1] + d * Math.sin(angle)];
      if (p[0] < 0 || p[1] < 0 || p[0] >= width || p[1] >= height || !free(p)) continue;
      add(p);
      found = true;
    }
    if (!found) active.splice(k, 1);
  }
  return out;
}

/** Point on a Bézier curve of any degree by repeated interpolation. */
export function deCasteljau(control: readonly Point[], t: number): Point {
  let points = [...control];
  while (points.length > 1) {
    points = points.slice(1).map((b, i): Point => {
      const a = points[i] as Point;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    });
  }
  return points[0] as Point;
}

export interface Arc {
  readonly center: Point;
  readonly rx: number;
  readonly ry: number;
  readonly start: number;
  readonly sweep: number;
}
/** Converts an SVG path arc from endpoints to a centre. Angles are in radians. */
export function arcCenter(
  from: Point,
  to: Point,
  radii: Point,
  rotation: number,
  large: boolean,
  positive: boolean,
): Arc {
  const [cos, sin] = [Math.cos(rotation), Math.sin(rotation)];
  const [hx, hy] = [(from[0] - to[0]) / 2, (from[1] - to[1]) / 2];
  const [x, y] = [cos * hx + sin * hy, cos * hy - sin * hx];
  let [rx, ry] = [Math.abs(radii[0]), Math.abs(radii[1])];
  // Radii too small to reach both endpoints are scaled up until they just do.
  const lambda = (x / rx) ** 2 + (y / ry) ** 2;
  if (lambda > 1) [rx, ry] = [rx * Math.sqrt(lambda), ry * Math.sqrt(lambda)];
  const under = (rx * y) ** 2 + (ry * x) ** 2;
  const factor = (large === positive ? -1 : 1) * Math.sqrt(Math.max(0, (rx * ry) ** 2 / under - 1));
  const [mx, my] = [(factor * rx * y) / ry, (-factor * ry * x) / rx];
  const start = Math.atan2((y - my) / ry, (x - mx) / rx);
  let sweep = Math.atan2((-y - my) / ry, (-x - mx) / rx) - start;
  if (positive && sweep < 0) sweep += 2 * Math.PI;
  if (!positive && sweep > 0) sweep -= 2 * Math.PI;
  const center: Point = [
    cos * mx - sin * my + (from[0] + to[0]) / 2,
    sin * mx + cos * my + (from[1] + to[1]) / 2,
  ];
  return { center, rx, ry, start, sweep };
}

/** Signed distance to a box centred on the origin. Negative inside. */
export function boxDistance(p: Point, half: Point): number {
  const [x, y] = [Math.abs(p[0]) - half[0], Math.abs(p[1]) - half[1]];
  return Math.hypot(Math.max(x, 0), Math.max(y, 0)) + Math.min(Math.max(x, y), 0);
}
