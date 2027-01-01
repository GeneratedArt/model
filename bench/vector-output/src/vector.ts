import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";

export type Point = readonly [number, number];
export type Segment =
  | { readonly kind: "line"; readonly to: Point }
  | { readonly kind: "quadratic"; readonly control: Point; readonly to: Point }
  | { readonly kind: "cubic"; readonly first: Point; readonly second: Point; readonly to: Point };
export interface Path {
  readonly id: string;
  readonly start: Point;
  readonly segments: readonly Segment[];
  readonly closed: boolean;
}
export interface Art {
  readonly version: 1;
  readonly page: readonly [width: number, height: number];
  readonly bleed: number;
  readonly fill: "nonzero" | "evenodd";
  readonly ink: string;
  readonly transform: readonly [number, number, number, number, number, number];
  readonly paths: readonly Path[];
  readonly iccDigest: string | null;
}
const finite = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;
const STROKE_WIDTH = 0.2;
const ident = /^[a-z][a-z0-9-]{0,47}$/u;
const point = (p: Point) =>
  Array.isArray(p) && (p.length as number) === 2 && p.every((n) => finite(n, -10000, 10000));
const dist = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mid = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const cross = (a: Point, b: Point, c: Point) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function subdivide(points: readonly Point[], tolerance: number, output: Point[], depth = 0) {
  const first = points[0],
    last = points.at(-1);
  if (first === undefined || last === undefined) throw new Error("empty_bezier");
  const dx = last[0] - first[0],
    dy = last[1] - first[1],
    size = dx * dx + dy * dy;
  const error = Math.max(
    ...points.map((p) => {
      const t =
        size < 1e-16
          ? 0
          : Math.max(0, Math.min(1, ((p[0] - first[0]) * dx + (p[1] - first[1]) * dy) / size));
      return dist(p, [first[0] + t * dx, first[1] + t * dy]);
    }),
  );
  if (error <= tolerance) {
    if (output.length >= 8192) throw new Error("path_expansion_budget");
    output.push(last);
    return;
  }
  if (depth === 16) throw new Error("curve_tolerance_unmet");
  const a = [first],
    b = [last];
  for (let row = points; row.length > 1;) {
    const next = row.slice(1).map((p, i) => mid(row[i] ?? p, p));
    const l = next[0],
      r = next.at(-1);
    if (l === undefined || r === undefined) throw new Error("empty_bezier");
    a.push(l);
    b.unshift(r);
    row = next;
  }
  subdivide(a, tolerance, output, depth + 1);
  subdivide(b, tolerance, output, depth + 1);
}
export function normalize(art: Art, tolerance = 0.025) {
  const [width, height] = art.page,
    [a, b, c, d, e, f] = art.transform;
  if (
    (art.version as unknown) !== 1 ||
    !finite(width, 1, 1000) ||
    !finite(height, 1, 1000) ||
    !finite(art.bleed, 0, 20) ||
    !finite(tolerance, 0.001, 2) ||
    !art.transform.every((n) => finite(n, -10000, 10000)) ||
    Math.abs(a * d - b * c) < 1e-9 ||
    !/^#[a-f0-9]{6}$/u.test(art.ink) ||
    !["nonzero", "evenodd"].includes(art.fill) ||
    art.paths.length < 1 ||
    art.paths.length > 64 ||
    (art.iccDigest !== null && !/^sha256:[a-f0-9]{64}$/u.test(art.iccDigest))
  )
    throw new Error("invalid_vector_art");
  const apply = (p: Point): Point => {
    if (!point(p)) throw new Error("invalid_path_point");
    const q: Point = [a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f];
    if (!point(q)) throw new Error("transformed_path_out_of_range");
    return q;
  };
  const names = new Set<string>();
  let total = 0;
  const contours = art.paths.map((path) => {
    if (
      !ident.test(path.id) ||
      names.has(path.id) ||
      path.segments.length < 1 ||
      path.segments.length > 192 ||
      typeof path.closed !== "boolean"
    )
      throw new Error("invalid_vector_path");
    const start = apply(path.start),
      points = [start];
    let last = start;
    for (const segment of path.segments) {
      const to = apply(segment.to);
      if (segment.kind === "line") points.push(to);
      else if (segment.kind === "quadratic")
        subdivide([last, apply(segment.control), to], tolerance, points);
      else if ((segment.kind as unknown) === "cubic")
        subdivide([last, apply(segment.first), apply(segment.second), to], tolerance, points);
      else throw new Error("unknown_path_operation");
      last = to;
    }
    if (path.closed && dist(start, last) > 1e-9) points.push(start);
    total += points.length;
    if (total > 16384) throw new Error("vector_expansion_budget");
    names.add(path.id);
    return { id: path.id, points, closed: path.closed };
  });
  const coordinates = contours.flatMap((p) => p.points);
  const x = coordinates.map((p) => p[0]),
    y = coordinates.map((p) => p[1]);
  return {
    contours,
    bounds: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)],
    tolerance,
    source: structuredDigest("vector-output/v1/geometry", art),
  };
}
type Contours = ReturnType<typeof normalize>["contours"];
export function contains(contours: Contours, p: Point, rule: Art["fill"]) {
  let winding = 0;
  for (const path of contours) {
    if (!path.closed) continue;
    for (let i = 1; i < path.points.length; i++) {
      const a = path.points[i - 1],
        b = path.points[i];
      if (a === undefined || b === undefined) continue;
      if (a[1] <= p[1] && b[1] > p[1] && cross(a, b, p) > 0) winding++;
      if (a[1] > p[1] && b[1] <= p[1] && cross(a, b, p) < 0) winding--;
    }
  }
  return rule === "nonzero" ? winding !== 0 : Math.abs(winding) % 2 === 1;
}
export function intersectsSelf(path: Contours[number]) {
  if (path.points.length > 512) throw new Error("intersection_work_budget");
  for (let i = 1; i < path.points.length; i++)
    for (let j = i + 2; j < path.points.length; j++) {
      if (i === 1 && j === path.points.length - 1 && path.closed) continue;
      const a = path.points[i - 1],
        b = path.points[i],
        c = path.points[j - 1],
        d = path.points[j];
      if (
        a &&
        b &&
        c &&
        d &&
        cross(a, b, c) * cross(a, b, d) < 0 &&
        cross(c, d, a) * cross(c, d, b) < 0
      )
        return true;
    }
  return false;
}
export function expandStroke(a: Point, b: Point, width: number) {
  const length = dist(a, b);
  if (!point(a) || !point(b) || !finite(width, 0.01, 100) || length < 1e-9)
    throw new Error("invalid_stroke_segment");
  const nx = ((a[1] - b[1]) * width) / (2 * length),
    ny = ((b[0] - a[0]) * width) / (2 * length);
  return [
    [a[0] + nx, a[1] + ny],
    [b[0] + nx, b[1] + ny],
    [b[0] - nx, b[1] - ny],
    [a[0] - nx, a[1] - ny],
  ] as const;
}
export function plotter(art: Art) {
  const p = normalize(art);
  let length = 0,
    travel = 0,
    pen: Point = [0, 0],
    lifts = 0;
  for (const curve of p.contours) {
    const first = curve.points[0];
    if (first === undefined) continue;
    travel += dist(pen, first);
    for (const [i, point] of curve.points.entries()) {
      const prior = curve.points[i - 1];
      if (prior !== undefined) length += dist(prior, point);
    }
    pen = curve.points.at(-1) ?? first;
    lifts++;
  }
  return {
    order: p.contours.map(({ id }) => id),
    length,
    travel,
    lifts,
    units: "mm",
    source: p.source,
  };
}
const format = (n: number) => Number(n.toFixed(5));
const isArray = (value: unknown): boolean => Array.isArray(value);
export function pathData(path: Path) {
  if (!isArray(path.segments) || path.segments.length < 1 || path.segments.length > 192)
    throw new Error("invalid_vector_path");

  const p = (a: Point) => {
    if (!point(a)) throw new Error("invalid_path_point");
    return `${format(a[0])} ${format(a[1])}`;
  };
  return [
    `M${p(path.start)}`,
    ...path.segments.map((seg) =>
      seg.kind === "line"
        ? `L${p(seg.to)}`
        : seg.kind === "quadratic"
          ? `Q${p(seg.control)} ${p(seg.to)}`
          : `C${p(seg.first)} ${p(seg.second)} ${p(seg.to)}`,
    ),
    ...(path.closed ? ["Z"] : []),
  ].join(" ");
}
export function editableSvg(art: Art) {
  const normalized = normalize(art);
  const [w, h] = art.page,
    bleed = art.bleed;
  const m = art.transform.map(format).join(" ");
  const fills = art.paths.filter(({ closed }) => closed),
    lines = art.paths.filter(({ closed }) => !closed);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w + 2 * bleed}mm" height="${h + 2 * bleed}mm" viewBox="${-bleed} ${-bleed} ${w + 2 * bleed} ${h + 2 * bleed}"><defs><clipPath id="crop"><rect width="${w}" height="${h}"/></clipPath></defs><g clip-path="url(#crop)"><g transform="matrix(${m})"><path id="compound" d="${fills.map(pathData).join(" ")}" fill="${art.ink}" fill-rule="${art.fill}"/>${lines.map((path) => `<path id="path-${path.id}" d="${pathData(path)}" fill="none" stroke="${art.ink}" stroke-width="${STROKE_WIDTH}"/>`).join("")}</g></g></svg>\n`;
  return {
    svg,
    artifact: sha256(svg),
    source: normalized.source,
    units: "mm",
    crop: [0, 0, w, h],
    bleed,
    profile: art.iccDigest,
    status: "vector-proof" as const,
    plotter: plotter(art),
  };
}
/** Expand the default SVG butt-cap/miter-join stroke in local space, then transform it. */
function strokePolygons(contours: Contours, [a, b, c, d, e, f]: Art["transform"]): Contours {
  const determinant = a * d - b * c;
  const toLocal = ([x, y]: Point): Point => [
    (d * (x - e) - c * (y - f)) / determinant,
    (-b * (x - e) + a * (y - f)) / determinant,
  ];
  const toPage = ([x, y]: Point): Point => [a * x + c * y + e, b * x + d * y + f];
  const output: Contours = [];
  for (const curve of contours) {
    if (curve.closed) continue;
    const points = curve.points.map(toLocal);
    const add = (polygon: readonly Point[]) => {
      const first = polygon[0];
      if (first === undefined) throw new Error("empty_stroke_polygon");
      output.push({ id: curve.id, closed: true, points: [...polygon, first].map(toPage) });
    };
    let previous: Point | undefined;
    for (let i = 1; i < points.length; i++) {
      const start = points[i - 1],
        end = points[i];
      if (start === undefined || end === undefined) throw new Error("invalid_stroke_points");
      const length = dist(start, end);
      if (length < 1e-9) continue;
      const normal: Point = [(start[1] - end[1]) / length, (end[0] - start[0]) / length];
      const half = STROKE_WIDTH / 2;
      if (previous !== undefined) {
        const turn = previous[0] * normal[1] - previous[1] * normal[0];
        const denominator = 1 + previous[0] * normal[0] + previous[1] * normal[1];
        if (Math.abs(turn) > 1e-9) {
          const side = turn > 0 ? -half : half;
          const p: Point = [start[0] + side * previous[0], start[1] + side * previous[1]];
          const q: Point = [start[0] + side * normal[0], start[1] + side * normal[1]];
          if (denominator < 0.125) add([start, p, q]);
          else
            add([
              start,
              p,
              [
                start[0] + (side * (previous[0] + normal[0])) / denominator,
                start[1] + (side * (previous[1] + normal[1])) / denominator,
              ],
              q,
            ]);
        }
      }
      add(expandStroke(start, end, STROKE_WIDTH));
      previous = normal;
    }
  }
  return output;
}
export function proofTile(
  art: Art,
  dpi: number,
  region: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
  overlap: number,
) {
  if (
    !Number.isInteger(dpi) ||
    !finite(dpi, 36, 600) ||
    !Number.isInteger(overlap) ||
    !finite(overlap, 0, 12) ||
    ![region.x, region.y, region.width, region.height].every(Number.isSafeInteger) ||
    region.width < 1 ||
    region.height < 1
  )
    throw new Error("invalid_raster_tile");
  const checked = normalize(art, Math.min(0.025, 25.4 / (dpi * 4)));
  const strokes = strokePolygons(checked.contours, art.transform);
  const fills = checked.contours.filter(({ closed }) => closed);
  const width = region.width + 2 * overlap,
    height = region.height + 2 * overlap;
  const work = width * height * [...fills, ...strokes].reduce((n, x) => n + x.points.length, 0);
  if (work > 8_000_000) throw new Error("vector_tile_budget");
  const mask = new Uint8Array(width * height),
    mm = 25.4 / dpi;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = (region.x + x - overlap + 0.5) * mm,
        v = (region.y + y - overlap + 0.5) * mm;
      if (
        u >= 0 &&
        v >= 0 &&
        u < art.page[0] &&
        v < art.page[1] &&
        (contains(fills, [u, v], art.fill) ||
          strokes.some((stroke) => contains([stroke], [u, v], "nonzero")))
      )
        mask[y * width + x] = 255;
    }
  return {
    x: region.x - overlap,
    y: region.y - overlap,
    width,
    height,
    dpi,
    mask,
    proof: "technical-preview" as const,
  };
}
