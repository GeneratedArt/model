import { inspectMesh, meshEntry, type Mesh, type Tangent } from "./mesh.ts";
import { add, cross, dot, mul, sub, unit, type Vec3 } from "./vector.ts";

/** Derive an orthonormal basis from indexed UV gradients. UV seam vertices remain separate. */
export function withTangents(mesh: Mesh): Mesh {
  inspectMesh(mesh);
  const u = mesh.positions.map((): Vec3 => [0, 0, 0]);
  const v = mesh.positions.map((): Vec3 => [0, 0, 0]);
  for (let at = 0; at < mesh.indices.length; at += 3) {
    const i = meshEntry(mesh.indices, at),
      j = meshEntry(mesh.indices, at + 1),
      k = meshEntry(mesh.indices, at + 2);
    const a = meshEntry(mesh.uv, i),
      b = meshEntry(mesh.uv, j),
      c = meshEntry(mesh.uv, k);
    const pu = sub(meshEntry(mesh.positions, j), meshEntry(mesh.positions, i));
    const pv = sub(meshEntry(mesh.positions, k), meshEntry(mesh.positions, i));
    const du = b[0] - a[0],
      dv = b[1] - a[1],
      eu = c[0] - a[0],
      ev = c[1] - a[1];
    const det = du * ev - dv * eu;
    if (Math.abs(det) < 1e-9) throw new Error("degenerate_tangent_uv");
    const direction = mul(sub(mul(pu, ev), mul(pv, dv)), 1 / det);
    const crossDirection = mul(sub(mul(pv, du), mul(pu, eu)), 1 / det);
    for (const index of [i, j, k]) {
      u[index] = add(meshEntry(u, index), direction);
      v[index] = add(meshEntry(v, index), crossDirection);
    }
  }
  const tangents = mesh.normals.map((normal, index): Tangent => {
    const a = meshEntry(u, index),
      b = meshEntry(v, index);
    const tangent = unit(sub(a, mul(normal, dot(a, normal))));
    return [...tangent, dot(cross(normal, tangent), b) < 0 ? -1 : 1];
  });
  const result = { ...mesh, tangents };
  inspectMesh(result);
  return result;
}
