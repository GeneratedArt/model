import type { Vec3 } from "../../three/src/transform.ts";
export type { Vec3 };
export type Vec2 = readonly [number, number];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export function unit(a: Vec3): Vec3 {
  const size = Math.hypot(...a);
  if (!Number.isFinite(size) || size < 1e-12) throw new Error("invalid_direction");
  return mul(a, 1 / size);
}
export function bounds3(points: readonly Vec3[]) {
  if (points.length === 0) throw new Error("empty_bounds");
  const lo: [number, number, number] = [Infinity, Infinity, Infinity],
    hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of points)
    for (const axis of [0, 1, 2] as const) {
      lo[axis] = Math.min(lo[axis], p[axis]);
      hi[axis] = Math.max(hi[axis], p[axis]);
    }
  return { lo, hi };
}

export const rotateY = (p: Vec3, radians: number): Vec3 => [
  p[0] * Math.cos(radians) + p[2] * Math.sin(radians),
  p[1],
  p[2] * Math.cos(radians) - p[0] * Math.sin(radians),
];

export const placePoint = (p: Vec3, offset: Vec3, yaw = 0): Vec3 =>
  add(offset, yaw === 0 ? p : rotateY(p, yaw));
