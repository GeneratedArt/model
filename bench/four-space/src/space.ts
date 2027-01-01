import { add, cross, dot, mul, sub, unit, type Vec3 } from "../../procedural-3d/src/vector.ts";

export type Vec4 = readonly [number, number, number, number];
type Edge = readonly [number, number];
export interface Polytope {
  readonly vertices: readonly Vec4[];
  readonly edges: readonly Edge[];
  readonly faces: readonly (readonly number[])[];
  readonly cells: readonly { readonly id: string; readonly vertices: readonly number[] }[];
}
const axes = [0, 1, 2, 3] as const;
const pairs = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
  [2, 3],
] as const;
const EPS = 1e-8;
export function tesseract(side = 1): Polytope {
  if (!Number.isFinite(side) || side <= EPS || side > 100)
    throw new Error("invalid_tesseract_scale");
  const vertices = Array.from({ length: 16 }, (_, i): Vec4 => [
    ((i & 1 ? 1 : -1) * side) / 2,
    ((i & 2 ? 1 : -1) * side) / 2,
    ((i & 4 ? 1 : -1) * side) / 2,
    ((i & 8 ? 1 : -1) * side) / 2,
  ]);
  const edges: Edge[] = [],
    faces: number[][] = [];
  for (let i = 0; i < 16; i++) {
    for (const axis of axes) if ((i & (1 << axis)) === 0) edges.push([i, i | (1 << axis)]);
    for (const [a, b] of pairs)
      if ((i & ((1 << a) | (1 << b))) === 0)
        faces.push([i, i | (1 << a), i | (1 << a) | (1 << b), i | (1 << b)]);
  }
  const cells = axes.flatMap((axis) =>
    [0, 1].map((side) => ({
      id: `cell-${axis}-${side}`,
      vertices: vertices.map((_, i) => i).filter((i) => ((i >> axis) & 1) === side),
    })),
  );
  return { vertices, edges, faces, cells };
}
export function simplex(): Polytope {
  const vertices = Array.from({ length: 5 }, (_, i): Vec4 => {
    const term = (j: number) =>
      (Math.SQRT2 * (i <= j ? 1 : i === j + 1 ? -(j + 1) : 0)) / Math.sqrt((j + 1) * (j + 2));
    return [term(0), term(1), term(2), term(3)];
  });
  const edges: Edge[] = [],
    faces: number[][] = [];
  for (let i = 0; i < 5; i++)
    for (let j = i + 1; j < 5; j++) {
      edges.push([i, j]);
      for (let k = j + 1; k < 5; k++) faces.push([i, j, k]);
    }
  return {
    vertices,
    edges,
    faces,
    cells: vertices.map((_, i) => ({
      id: `simplex-cell-${i}`,
      vertices: vertices.map((_, j) => j).filter((j) => j !== i),
    })),
  };
}
const planes = { xy: [0, 1], xz: [0, 2], xw: [0, 3], yz: [1, 2], yw: [1, 3], zw: [2, 3] } as const;
export type Plane = keyof typeof planes;
export interface Spin {
  readonly plane: Plane;
  readonly radians: number;
}
export function spin(point: Vec4, turns: readonly Spin[]): Vec4 {
  if (
    (point.length as number) !== 4 ||
    point.some((x) => !Number.isFinite(x) || Math.abs(x) > 1000) ||
    turns.length > 12
  )
    throw new Error("invalid_rotation");
  const p: [number, number, number, number] = [...point];
  for (const { plane, radians } of turns) {
    if (
      !Object.hasOwn(planes, plane) ||
      !Number.isFinite(radians) ||
      Math.abs(radians) > 64 * Math.PI
    )
      throw new Error("invalid_rotation");
    const [a, b] = planes[plane],
      x = p[a],
      y = p[b],
      c = Math.cos(radians),
      s = Math.sin(radians);
    p[a] = c * x - s * y;
    p[b] = s * x + c * y;
  }
  return p;
}
export function rotated(form: Polytope, turns: readonly Spin[]): Polytope {
  return { ...form, vertices: form.vertices.map((point) => spin(point, turns)) };
}
const dot4 = (a: Vec4, b: Vec4) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
const mix = (a: Vec4, b: Vec4, t: number): Vec4 => [
  a[0] + t * (b[0] - a[0]),
  a[1] + t * (b[1] - a[1]),
  a[2] + t * (b[2] - a[2]),
  a[3] + t * (b[3] - a[3]),
];
const xyz = (p: Vec4): Vec3 => [p[0], p[1], p[2]];

export function projectEdges(
  form: Polytope,
  view:
    | { readonly kind: "orthographic" }
    | { readonly kind: "perspective"; readonly eye: number; readonly near: number },
) {
  if (
    view.kind === "perspective" &&
    (!Number.isFinite(view.eye) ||
      !Number.isFinite(view.near) ||
      view.eye <= view.near ||
      view.near < 0.01 ||
      view.eye > 100)
  )
    throw new Error("invalid_four_camera");
  return form.edges.flatMap(([i, j], id) => {
    let a = form.vertices[i],
      b = form.vertices[j];
    if (!a || !b) throw new Error("broken_incidence");
    let clipped = false;
    if (view.kind === "orthographic")
      return [{ id, a: xyz(a), b: xyz(b), clipped, depth: (a[3] + b[3]) / 2 }];
    const da = view.eye - a[3],
      db = view.eye - b[3];
    if (Math.max(da, db) < view.near) return [];
    if (Math.min(da, db) < view.near) {
      const onPlane = mix(a, b, (view.near - da) / (db - da));
      if (da < view.near) a = onPlane;
      else b = onPlane;
      clipped = true;
    }
    const position = (p: Vec4) => mul(xyz(p), view.eye / Math.max(view.near, view.eye - p[3]));
    return [{ id, a: position(a), b: position(b), clipped, depth: (a[3] + b[3]) / 2 }];
  });
}
function basis(n: Vec4): readonly Vec4[] {
  const perpendicular: Vec4[] = [];
  for (const axis of axes) {
    let v: Vec4 = [axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0, axis === 3 ? 1 : 0];
    for (const u of [n, ...perpendicular])
      v = [
        v[0] - dot4(v, u) * u[0],
        v[1] - dot4(v, u) * u[1],
        v[2] - dot4(v, u) * u[2],
        v[3] - dot4(v, u) * u[3],
      ];
    const length = Math.hypot(...v);
    if (length > EPS)
      perpendicular.push([v[0] / length, v[1] / length, v[2] / length, v[3] / length]);
  }
  return perpendicular;
}
const mean = (points: readonly Vec3[]) => mul(points.reduce(add, [0, 0, 0]), 1 / points.length);

export function section(form: Polytope, normal: Vec4, offset: number) {
  if (
    (normal.length as number) !== 4 ||
    !normal.every(Number.isFinite) ||
    Math.abs(Math.hypot(...normal) - 1) > EPS ||
    !Number.isFinite(offset)
  )
    throw new Error("invalid_section_plane");
  if (form.vertices.length > 128 || form.edges.length > 512 || form.cells.length > 64)
    throw new Error("slice_budget");
  const [u, v, w] = basis(normal);
  if (!u || !v || !w) throw new Error("section_basis_degenerate");
  const points = new Map<
    string,
    { id: string; p: Vec3; source: Vec4; owners: readonly number[] }
  >();
  const put = (id: string, source: Vec4, owners: readonly number[]) => {
    points.set(id, { id, p: [dot4(source, u), dot4(source, v), dot4(source, w)], source, owners });
  };
  const signed = form.vertices.map((p) => dot4(p, normal) - offset);
  for (const [i, p] of form.vertices.entries())
    if (Math.abs(signed[i] ?? Infinity) <= EPS) put(`v${i}`, p, [i]);
  for (const [i, j] of form.edges) {
    const a = form.vertices[i],
      b = form.vertices[j],
      sa = signed[i],
      sb = signed[j];
    if (!a || !b || sa === undefined || sb === undefined) throw new Error("broken_incidence");
    if ((sa < -EPS && sb > EPS) || (sa > EPS && sb < -EPS))
      put(`e${i}-${j}`, mix(a, b, sa / (sa - sb)), [i, j]);
  }
  const vertices = [...points.values()];
  if (vertices.length === 0) return { vertices, faces: [], coincident: [] };
  const center = mean(vertices.map(({ p }) => p));
  const faces: { id: string; vertices: string[]; normal: Vec3 }[] = [],
    coincident: string[] = [];
  const seen = new Set<string>();
  for (const cell of form.cells) {
    if (cell.vertices.every((i) => Math.abs(signed[i] ?? Infinity) <= EPS)) {
      coincident.push(cell.id);
      continue;
    }
    const polygon = vertices.filter(({ owners }) => owners.every((i) => cell.vertices.includes(i)));
    const key = polygon
      .map(({ id }) => id)
      .sort()
      .join("/");
    if (polygon.length < 3 || seen.has(key)) continue;
    const c = mean(polygon.map(({ p }) => p)),
      first = polygon[0];
    if (!first) continue;
    const axis = unit(sub(first.p, c));
    const other = polygon
      .map(({ p }) => cross(axis, sub(p, c)))
      .find((n) => Math.hypot(...n) > EPS);
    if (!other) continue;
    let n = unit(other);
    if (dot(n, sub(c, center)) < 0) n = mul(n, -1);
    const tangent = cross(n, axis);
    const order = (p: Vec3) => Math.atan2(dot(tangent, sub(p, c)), dot(axis, sub(p, c)));
    faces.push({
      id: cell.id,
      vertices: polygon.sort((a, b) => order(a.p) - order(b.p)).map(({ id }) => id),
      normal: n,
    });
    seen.add(key);
  }
  return { vertices, faces, coincident };
}
