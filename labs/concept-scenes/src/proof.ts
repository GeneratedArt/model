import {
  bounds3,
  cross,
  dot,
  placePoint,
  sub,
  type Vec3,
} from "../../../bench/procedural-3d/src/vector.ts";
import type { Instance } from "../../../bench/procedural-3d/src/mesh.ts";

type View = "front" | "side" | "top";
function coordinates(p: Vec3, view: View): Vec3 {
  if (view === "front") return [p[0], p[1], p[2]];
  if (view === "side") return [-p[2], p[1], p[0]];
  return [p[0], -p[2], p[1]];
}
const edge = (ax: number, ay: number, bx: number, by: number, px: number, py: number) =>
  (bx - ax) * (py - ay) - (by - ay) * (px - ax);
export function visibility(instances: readonly Instance[], view: View, size = 64) {
  if (
    instances.length < 1 ||
    instances.length > 128 ||
    !Number.isInteger(size) ||
    size < 16 ||
    size > 128
  )
    throw new Error("view_budget");
  const p = instances.map((part) =>
    part.mesh.positions.map((v) => coordinates(placePoint(v, part.offset, part.yaw), view)),
  );
  const bounds = bounds3(p.flat());
  const extent = Math.max(bounds.hi[0] - bounds.lo[0], bounds.hi[1] - bounds.lo[1]);
  if (extent < 1e-6) throw new Error("flat_view");
  const scale = (size - 4) / extent,
    depths = new Float64Array(size * size),
    owners = new Uint16Array(size * size);
  depths.fill(-Infinity);
  let work = 0;
  for (const [i, part] of instances.entries()) {
    const points = p[i]?.map(
      ([x, y, z]) => [2 + (x - bounds.lo[0]) * scale, 2 + (y - bounds.lo[1]) * scale, z] as const,
    );
    if (!points) continue;
    for (let k = 0; k < part.mesh.indices.length; k += 3) {
      const a = points[part.mesh.indices[k] ?? -1],
        b = points[part.mesh.indices[k + 1] ?? -1],
        c = points[part.mesh.indices[k + 2] ?? -1];
      if (!a || !b || !c) throw new Error("invalid_view_triangle");
      const area = edge(a[0], a[1], b[0], b[1], c[0], c[1]);
      if (Math.abs(area) < 1e-10) continue;
      const left = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))),
        right = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const bottom = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))),
        top = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      work += (right - left + 1) * (top - bottom + 1);
      if (work > 8_000_000) throw new Error("view_work_budget");
      for (let y = bottom; y <= top; y++)
        for (let x = left; x <= right; x++) {
          const aa = edge(b[0], b[1], c[0], c[1], x + 0.5, y + 0.5) / area,
            bb = edge(c[0], c[1], a[0], a[1], x + 0.5, y + 0.5) / area,
            cc = 1 - aa - bb;
          if (Math.min(aa, bb, cc) < -1e-9) continue;
          const z = aa * a[2] + bb * b[2] + cc * c[2],
            at = y * size + x;
          if (z > (depths[at] ?? Infinity)) {
            depths[at] = z;
            owners[at] = i + 1;
          }
        }
    }
  }
  const counts = new Map(instances.map(({ id }) => [id, 0]));
  for (const owner of owners) {
    const id = instances[owner - 1]?.id;
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return { size, view, counts, owners, work };
}
export function multiView(instances: readonly Instance[]) {
  const thickness = instances.some(({ mesh }) => {
    const [origin, ...points] = mesh.positions;
    if (!origin) return false;
    const offsets = points.map((point) => sub(point, origin));
    const along = offsets.reduce<Vec3>(
      (best, p) => (dot(p, p) > dot(best, best) ? p : best),
      [0, 0, 0],
    );
    const normal = offsets
      .map((p) => cross(along, p))
      .reduce<Vec3>((best, p) => (dot(p, p) > dot(best, best) ? p : best), [0, 0, 0]);
    return (
      Math.hypot(...normal) > 1e-8 &&
      offsets.some((p) => Math.abs(dot(normal, p)) >= 0.02 * Math.hypot(...normal))
    );
  });
  if (!thickness) throw new Error("billboard_only");
  const views = (["front", "side", "top"] as const).map((view) => visibility(instances, view));
  const hidden = instances
    .filter(({ id }) => views.every(({ counts }) => (counts.get(id) ?? 0) === 0))
    .map(({ id }) => id);
  return {
    views,
    hidden,
    observation: "orthographic-painted-pixel-owners" as const,
    transparency: "nearest-surface-only" as const,
  };
}
