import { inspectMesh, meshEntry, type Instance, type Mesh } from "./mesh.ts";
import { cross, mul, add, placePoint, rotateY, sub, unit, type Vec2, type Vec3 } from "./vector.ts";

const EPSILON = 1e-8;
interface Vertex {
  readonly point: Vec3;
  readonly normal: Vec3;
  readonly uv: Vec2;
}

function halfSpace(corners: readonly Vertex[], distance: (v: Vertex) => number): Vertex[] {
  const polygon: Vertex[] = [];
  for (const [j, a] of corners.entries()) {
    const b = meshEntry(corners, (j + 1) % corners.length);
    const da = distance(a),
      db = distance(b);
    if (da <= EPSILON) polygon.push(a);
    if ((da < -EPSILON && db > EPSILON) || (da > EPSILON && db < -EPSILON)) {
      const t = da / (da - db);
      polygon.push({
        point: add(a.point, mul(sub(b.point, a.point), t)),
        normal: unit(add(a.normal, mul(sub(b.normal, a.normal), t))),
        uv: [a.uv[0] + t * (b.uv[0] - a.uv[0]), a.uv[1] + t * (b.uv[1] - a.uv[1])],
      });
    }
  }
  return polygon;
}

/** Clip original triangle data to the near half-space of a world Z plane. */
export function cutaway(parts: readonly Instance[], z: number) {
  if (
    !Number.isFinite(z) ||
    Math.abs(z) > 100 ||
    parts.length < 1 ||
    parts.length > 128 ||
    parts.reduce((sum, part) => sum + part.mesh.indices.length, 0) > 180_000
  )
    throw new Error("cutaway_budget");
  const shortened: Instance[] = [],
    omitted: string[] = [];
  for (const part of parts) {
    inspectMesh(part.mesh);
    const vertices = part.mesh.positions.map((p, index): Vertex => ({
      point: placePoint(p, part.offset, part.yaw),
      normal: rotateY(meshEntry(part.mesh.normals, index), part.yaw ?? 0),
      uv: meshEntry(part.mesh.uv, index),
    }));
    if (vertices.every(({ point }) => point[2] <= z + EPSILON)) {
      shortened.push(part);
      continue;
    }
    const positions: Vec3[] = [],
      normals: Vec3[] = [],
      uv: Vec2[] = [],
      indices: number[] = [];
    for (let i = 0; i < part.mesh.indices.length; i += 3) {
      const corners = part.mesh.indices.slice(i, i + 3).map((index) => meshEntry(vertices, index));
      const polygon = halfSpace(corners, ({ point }) => point[2] - z);
      const chart = polygon.map(({ uv }) => uv[0]);
      // Box faces legitimately span the full U domain. Split their new triangles
      // along the continuous chart so they cannot look like a wrapping seam.
      const pieces =
        Math.max(...chart) - Math.min(...chart) > 0.999
          ? [
              halfSpace(polygon, ({ uv }) => uv[0] - 0.5),
              halfSpace(polygon, ({ uv }) => 0.5 - uv[0]),
            ]
          : [polygon];
      for (const piece of pieces) {
        const root = piece[0];
        if (!root) continue;
        for (let j = 1; j + 1 < piece.length; j++) {
          const b = meshEntry(piece, j),
            c = meshEntry(piece, j + 1);
          if (Math.hypot(...cross(sub(b.point, root.point), sub(c.point, root.point))) < 1e-10)
            continue;
          if (positions.length + 3 > 20_000) throw new Error("cutaway_vertex_budget");
          const base = positions.length;
          positions.push(root.point, b.point, c.point);
          normals.push(root.normal, b.normal, c.normal);
          uv.push(root.uv, b.uv, c.uv);
          indices.push(base, base + 1, base + 2);
        }
      }
    }
    if (!indices.length) omitted.push(part.id);
    else {
      const mesh: Mesh = { positions, normals, uv, indices };
      inspectMesh(mesh);
      shortened.push({ id: part.id, mesh, offset: [0, 0, 0], material: part.material });
    }
  }
  return {
    instances: shortened,
    omitted,
    plane: { axis: "z", offset: z, kept: "lower" },
    losses: ["open-cut-edges", "regenerate-tangents-for-clipped-parts"] as const,
  };
}
