import { add, bounds3, cross, dot, mul, sub, unit, type Vec2, type Vec3 } from "./vector.ts";

import { inspectBaseTexture, type BaseTexture } from "./texture.ts";

export type Tangent = readonly [number, number, number, number];

export interface Mesh {
  readonly positions: readonly Vec3[];
  readonly normals: readonly Vec3[];
  readonly uv: readonly Vec2[];
  readonly indices: readonly number[];
  readonly tangents?: readonly Tangent[];
}
export interface Instance {
  readonly id: string;
  readonly mesh: Mesh;
  readonly material: Material;
  readonly offset: Vec3;
  readonly yaw?: number;
}
export interface Material {
  readonly rgba: readonly [number, number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly colorSpace: "linear-srgb";
  readonly baseTexture?: BaseTexture;
}
const bounded = (n: number, min: number, max: number) => Number.isFinite(n) && min <= n && n <= max;
const resolution = (n: number, min: number, max: number) =>
  Number.isSafeInteger(n) && bounded(n, min, max);
export const matte: Material = {
  rgba: [0.18, 0.42, 0.34, 1],
  roughness: 0.72,
  metallic: 0,
  colorSpace: "linear-srgb",
};
export function checkMaterial(m: Material) {
  if (
    (m.colorSpace as unknown) !== "linear-srgb" ||
    (m.rgba.length as number) !== 4 ||
    ![...m.rgba, m.roughness, m.metallic].every((x) => bounded(x, 0, 1))
  )
    throw new Error("material_transfer_or_range");
  if (m.baseTexture !== undefined) inspectBaseTexture(m.baseTexture);
}

function patch(
  rows: number,
  cols: number,
  at: (u: number, v: number) => { p: Vec3; n: Vec3 },
): Mesh {
  const positions: Vec3[] = [],
    normals: Vec3[] = [],
    uv: Vec2[] = [],
    indices: number[] = [];
  for (let row = 0; row <= rows; row++)
    for (let col = 0; col <= cols; col++) {
      const u = col / cols,
        v = row / rows;
      const { p, n } = at(u, v);
      positions.push(p);
      normals.push(unit(n));
      uv.push([u, v]);
      if (row > 0 && col > 0) {
        const d = row * (cols + 1) + col,
          c = d - 1,
          b = d - cols - 1,
          a = b - 1;
        indices.push(a, b, c, b, d, c);
      }
    }
  return { positions, normals, uv, indices };
}

export function lathe(profile: readonly Vec2[], sides: number): Mesh {
  if (
    !resolution(sides, 6, 128) ||
    profile.length < 2 ||
    profile.length > 65 ||
    profile.some(
      ([r, y], i) =>
        !bounded(r, 0.01, 100) ||
        !bounded(y, -100, 100) ||
        (i > 0 && y <= (profile[i - 1]?.[1] ?? Infinity)),
    )
  )
    throw new Error("invalid_lathe");
  return patch(profile.length - 1, sides, (u, v) => {
    const row = Math.round(v * (profile.length - 1));
    const [r, y] = profile[row] ?? [0, 0],
      [a, b] = profile[Math.max(0, row - 1)] ?? [0, 0],
      [c, d] = profile[Math.min(row + 1, profile.length - 1)] ?? [0, 0];
    const t = -2 * Math.PI * u,
      x = Math.cos(t),
      z = Math.sin(t);
    return { p: [r * x, y, r * z], n: [(d - b) * x, a - c, (d - b) * z] };
  });
}

/** Sweep a fixed radius around a bounded planar XY path with the cross section in its normal plane. */
export function sweep(path: readonly Vec2[], radius: number, sides: number): Mesh {
  if (
    path.length < 2 ||
    path.length > 65 ||
    !resolution(sides, 6, 48) ||
    !bounded(radius, 0.01, 2) ||
    path.some((p) => p.some((x) => !bounded(x, -100, 100)))
  )
    throw new Error("invalid_sweep");
  return patch(path.length - 1, sides, (u, v) => {
    const row = Math.round(v * (path.length - 1)),
      p = path[row] ?? [0, 0],
      a = path[Math.max(0, row - 1)] ?? [0, 0],
      b = path[Math.min(path.length - 1, row + 1)] ?? [0, 0];
    const n = unit([a[1] - b[1], b[0] - a[0], 0]);
    const t = 2 * Math.PI * u;
    const direction = add(mul(n, Math.cos(t)), [0, 0, Math.sin(t)]);
    return { p: add([p[0], p[1], 0], mul(direction, radius)), n: direction };
  });
}

export function surface(size: number, amp: number, steps: number, seed: number): Mesh {
  if (
    !bounded(size, 0.1, 50) ||
    !bounded(amp, 0, 2) ||
    !resolution(steps, 2, 128) ||
    !resolution(seed, 0, 0xffffffff)
  )
    throw new Error("invalid_surface");
  const phase = (seed % 421) / 67;
  return patch(steps, steps, (u, v) => {
    const x = (u - 0.5) * size,
      z = (0.5 - v) * size;
    return {
      p: [x, amp * Math.sin(x + phase) * Math.cos(z), z],
      n: [-amp * Math.cos(x + phase) * Math.cos(z), 1, amp * Math.sin(x + phase) * Math.sin(z)],
    };
  });
}

export function box(size: Vec3): Mesh {
  if (size.some((x) => !bounded(x, 0.01, 100))) throw new Error("invalid_box");
  const corners: Vec3[] = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ];
  const faces = [
    { p: [0, 3, 2, 1], n: [0, 0, -1] },
    { p: [4, 5, 6, 7], n: [0, 0, 1] },
    { p: [0, 4, 7, 3], n: [-1, 0, 0] },
    { p: [1, 2, 6, 5], n: [1, 0, 0] },
    { p: [0, 1, 5, 4], n: [0, -1, 0] },
    { p: [3, 7, 6, 2], n: [0, 1, 0] },
  ];
  const positions: Vec3[] = [],
    normals: Vec3[] = [],
    uv: Vec2[] = [],
    indices: number[] = [];
  for (const face of faces) {
    const base = positions.length;
    for (const index of face.p) {
      const p = corners[index] ?? [0, 0, 0];
      positions.push([(p[0] * size[0]) / 2, (p[1] * size[1]) / 2, (p[2] * size[2]) / 2]);
      normals.push([face.n[0] ?? 0, face.n[1] ?? 0, face.n[2] ?? 0]);
    }
    uv.push([0, 0], [1, 0], [1, 1], [0, 1]);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, uv, indices };
}

export function instanceField(count: number, seed: number, step: number) {
  if (!resolution(count, 1, 64) || !resolution(seed, 0, 0xffffffff) || !bounded(step, 0.2, 3))
    throw new Error("invalid_instance_grid");
  const mesh = box([0.16, 0.24, 0.16]);
  return Array.from({ length: count }, (_, i): Instance => ({
    id: `tile-${i}`,
    mesh,
    material: matte,
    offset: [
      (i % 8) * step,
      (((Math.imul(i + 1, seed) | 0) >>> 0) % 17) / 24,
      Math.floor(i / 8) * step,
    ],
  }));
}

/** Resolve a topology index without trusting unchecked array indexing. */
export function meshEntry<T>(entries: readonly T[], index: number): T {
  const value = entries[index];
  if (value === undefined) throw new Error("invalid_index");
  return value;
}

export function inspectMesh(mesh: Mesh) {
  const n = mesh.positions.length;
  if (
    !resolution(n, 3, 20_000) ||
    mesh.indices.length < 3 ||
    mesh.indices.length > 120_000 ||
    mesh.indices.length % 3 !== 0 ||
    mesh.normals.length !== n ||
    mesh.uv.length !== n ||
    (mesh.tangents !== undefined && mesh.tangents.length !== n)
  )
    throw new Error("mesh_budget_or_shape");
  if (
    mesh.positions.some(
      (p) => (p.length as number) !== 3 || p.some((x) => !bounded(x, -1000, 1000)),
    )
  )
    throw new Error("invalid_position");
  if (mesh.uv.some((p) => (p.length as number) !== 2 || p.some((x) => !bounded(x, 0, 1))))
    throw new Error("uv_range");
  if (
    mesh.normals.some(
      (p) =>
        (p.length as number) !== 3 ||
        Math.abs(Math.hypot(...p) - 1) > 1e-4 ||
        !p.every(Number.isFinite),
    )
  )
    throw new Error("normal_length");
  if (mesh.tangents !== undefined)
    for (const [i, tangent] of mesh.tangents.entries()) {
      const [x, y, z, sign] = tangent;
      const normal = mesh.normals[i];
      if (
        (tangent.length as number) !== 4 ||
        !normal ||
        Math.abs(Math.hypot(x, y, z) - 1) > 1e-4 ||
        ![x, y, z].every(Number.isFinite) ||
        (sign !== -1 && sign !== 1) ||
        Math.abs(dot([x, y, z], normal)) > 1e-4
      )
        throw new Error("invalid_mesh_tangent");
    }
  for (let at = 0; at < mesh.indices.length; at += 3) {
    const i = mesh.indices[at] ?? -1,
      j = mesh.indices[at + 1] ?? -1,
      k = mesh.indices[at + 2] ?? -1;
    const a = mesh.positions[i],
      b = mesh.positions[j],
      c = mesh.positions[k],
      u = mesh.normals[i],
      v = mesh.normals[j],
      w = mesh.normals[k];
    if (
      !resolution(i, 0, n - 1) ||
      !resolution(j, 0, n - 1) ||
      !resolution(k, 0, n - 1) ||
      !a ||
      !b ||
      !c ||
      !u ||
      !v ||
      !w
    )
      throw new Error("invalid_index");
    const face = cross(sub(b, a), sub(c, a));
    if (Math.hypot(...face) < 1e-10) throw new Error("degenerate_triangle");
    if (dot(face, add(add(u, v), w)) <= 0) throw new Error("inverted_winding_or_normal");
    const pa = mesh.uv[i],
      pb = mesh.uv[j],
      pc = mesh.uv[k];
    if (
      pa &&
      pb &&
      pc &&
      Math.max(pa[0], pb[0], pc[0]) - Math.min(pa[0], pb[0], pc[0]) > 0.999 &&
      n > 24
    )
      throw new Error("uv_seam_crossing");
  }
  return {
    bounds: bounds3(mesh.positions),
    vertices: n,
    triangles: mesh.indices.length / 3,
    bytes: n * (mesh.tangents === undefined ? 32 : 48) + mesh.indices.length * 4,
  };
}

/** One orientable façade patch. Its analytic normal follows the XY parameterization. */
export function foldedPanel(
  width: number,
  height: number,
  amplitude: number,
  folds: number,
  phase: number,
): Mesh {
  if (
    !bounded(width, 0.1, 12) ||
    !bounded(height, 0.1, 12) ||
    !bounded(amplitude, 0, 0.5) ||
    !resolution(folds, 1, 8) ||
    !bounded(phase, -2 * Math.PI, 2 * Math.PI)
  )
    throw new Error("invalid_folded_panel");
  return patch(12, folds * 10, (u, v) => {
    const t = 2 * Math.PI * folds * u + phase;
    const wave = 0.58 + 0.42 * Math.sin(Math.PI * v);
    const dzdx = (amplitude * 2 * Math.PI * folds * Math.cos(t) * wave) / width;
    const dzdy = (amplitude * 0.42 * Math.PI * Math.sin(t) * Math.cos(Math.PI * v)) / height;
    return {
      p: [(u - 0.5) * width, (v - 0.5) * height, amplitude * Math.sin(t) * wave],
      n: [-dzdx, -dzdy, 1],
    };
  });
}
