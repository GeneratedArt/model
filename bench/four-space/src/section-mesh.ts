import { inspectMesh, type Mesh } from "../../procedural-3d/src/mesh.ts";
import { cross, dot, sub, unit, type Vec2, type Vec3 } from "../../procedural-3d/src/vector.ts";
import type { section } from "./space.ts";

/** Triangulate a closed convex section, preserving face and source-edge IDs in the editable cut. */
export function meshSection(cut: ReturnType<typeof section>) {
  if (cut.coincident.length || cut.faces.length < 4) throw new Error("non_solid_section");
  const vertices = new Map(cut.vertices.map((vertex) => [vertex.id, vertex.p]));
  const edges = new Map<string, number>();
  const positions: Vec3[] = [],
    normals: Vec3[] = [],
    uv: Vec2[] = [],
    indices: number[] = [];
  const faceRuns = [];
  for (const { id, vertices: ids, normal } of cut.faces) {
    const points = ids.map((key) => {
      const point = vertices.get(key);
      if (point === undefined) throw new Error("missing_section_vertex");
      return point;
    });
    const [a, b] = points;
    if (ids.length < 3 || new Set(ids).size !== ids.length || !a || !b)
      throw new Error("invalid_section_face");
    const u = unit(sub(b, a));
    const v = cross(normal, u);
    const planar = points.map((point) => [dot(u, sub(point, a)), dot(v, sub(point, a))] as const);
    const [us, vs] = [planar.map(([x]) => x), planar.map(([, y]) => y)];
    const minU = Math.min(...us),
      minV = Math.min(...vs);
    const span = Math.max(Math.max(...us) - minU, Math.max(...vs) - minV);
    if (!Number.isFinite(span) || span <= 1e-8) throw new Error("invalid_section_face");
    const start = indices.length;
    const base = positions.length;
    for (const [i, point] of points.entries()) {
      positions.push(point);
      normals.push(normal);
      uv.push([
        0.1 + (((us[i] ?? minU) - minU) * 0.8) / span,
        0.1 + (((vs[i] ?? minV) - minV) * 0.8) / span,
      ]);
      const edge = [ids[i], ids[(i + 1) % ids.length]].sort().join("/");
      edges.set(edge, (edges.get(edge) ?? 0) + 1);
    }
    for (let i = 1; i < points.length - 1; i++) indices.push(base, base + i, base + i + 1);
    faceRuns.push({ id, firstTriangle: start / 3, triangles: (indices.length - start) / 3 });
  }
  if (
    [...edges.values()].some((degree) => degree !== 2) ||
    vertices.size - edges.size + cut.faces.length !== 2
  )
    throw new Error("open_section_boundary");
  const mesh: Mesh = { positions, normals, uv, indices };
  return { mesh, metrics: inspectMesh(mesh), faceRuns, edgeCount: edges.size };
}
