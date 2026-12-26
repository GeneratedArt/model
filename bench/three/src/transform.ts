/**
 * An independent transform and projection model. Matrices are 4 by 4, stored by column,
 * and act on column vectors, so `a * b` applies b first.
 */
export type Vec3 = readonly [number, number, number];
export type Mat4 = readonly number[];
export type EulerOrder = "XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX";

const cell = (m: Mat4, row: number, column: number): number => m[column * 4 + row] ?? 0;
const build = (at: (row: number, column: number) => number): Mat4 =>
  Array.from({ length: 16 }, (_, i) => at(i % 4, Math.floor(i / 4)));

export const identity: Mat4 = build((r, c) => (r === c ? 1 : 0));

export const multiply = (a: Mat4, b: Mat4): Mat4 =>
  build((r, c) => [0, 1, 2, 3].reduce((sum, k) => sum + cell(a, r, k) * cell(b, k, c), 0));

export const translation = (v: Vec3): Mat4 =>
  build((r, c) => (c === 3 ? (r < 3 ? (v[r] ?? 0) : 1) : r === c ? 1 : 0));

export const scaling = (v: Vec3): Mat4 => build((r, c) => (r !== c ? 0 : r < 3 ? (v[r] ?? 0) : 1));

/** Rotation about any axis, by Rodrigues' formula. */
export function rotation(axis: Vec3, radians: number): Mat4 {
  const length = Math.hypot(...axis);
  if (length === 0) throw new RangeError("a rotation needs an axis");
  const n = axis.map((v) => v / length);
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return build((r, c) => {
    if (r === 3 || c === 3) return r === c ? 1 : 0;
    const along = (n[r] ?? 0) * (n[c] ?? 0) * (1 - cos);
    if (r === c) return along + cos;
    // The sign of the cross-product term follows the cyclic order of the axes.
    const other = n[3 - r - c] ?? 0;
    return along + (c === (r + 2) % 3 ? 1 : -1) * other * sin;
  });
}

const AXES: Record<string, Vec3> = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };

/** "XYZ" means the product Rx * Ry * Rz, so the Z rotation reaches a point first. */
export const euler = (angles: Vec3, order: EulerOrder): Mat4 =>
  order
    .split(/(?=[XYZ])/)
    .reduce(
      (m, axis) => multiply(m, rotation(AXES[axis] ?? [0, 0, 0], angles["XYZ".indexOf(axis)] ?? 0)),
      identity,
    );

/** Scale, then rotate, then move. */
export const compose = (move: Vec3, turn: Mat4, scale: Vec3): Mat4 =>
  multiply(multiply(translation(move), turn), scaling(scale));

const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a);
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** World to camera space. The camera looks down its own negative Z axis. */
export function view(eye: Vec3, target: Vec3, up: Vec3 = [0, 1, 0]): Mat4 {
  const back = unit(minus(eye, target));
  const right = unit(cross(up, back));
  const rows = [right, cross(back, right), back];
  return build((r, c) => {
    const row = rows[r];
    if (!row) return c === 3 ? 1 : 0;
    return c === 3 ? -dot(row, eye) : (row[c] ?? 0);
  });
}

export function perspective(fovDegrees: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan((fovDegrees * Math.PI) / 360);
  const entries: Record<string, number> = {
    "0,0": f / aspect,
    "1,1": f,
    "2,2": (near + far) / (near - far),
    "2,3": (2 * near * far) / (near - far),
    "3,2": -1,
  };
  return build((r, c) => entries[`${r},${c}`] ?? 0);
}

export function orthographic(
  left: number,
  right: number,
  top: number,
  bottom: number,
  near: number,
  far: number,
): Mat4 {
  const entries: Record<string, number> = {
    "0,0": 2 / (right - left),
    "1,1": 2 / (top - bottom),
    "2,2": 2 / (near - far),
    "0,3": -(right + left) / (right - left),
    "1,3": -(top + bottom) / (top - bottom),
    "2,3": (near + far) / (near - far),
    "3,3": 1,
  };
  return build((r, c) => entries[`${r},${c}`] ?? 0);
}

/** Pixel position from the top left corner, or null when the point is behind the camera. */
export function toPixel(
  clipFromLocal: Mat4,
  p: Vec3,
  width: number,
  height: number,
): { x: number; y: number } | null {
  const [x = 0, y = 0, , w = 0] = [0, 1, 2, 3].map(
    (r) =>
      cell(clipFromLocal, r, 0) * p[0] +
      cell(clipFromLocal, r, 1) * p[1] +
      cell(clipFromLocal, r, 2) * p[2] +
      cell(clipFromLocal, r, 3),
  );
  if (w <= 0) return null;
  return { x: ((x / w + 1) / 2) * width, y: ((1 - y / w) / 2) * height };
}

export const largestDifference = (a: Mat4, b: Mat4): number =>
  a.length === b.length ? Math.max(...a.map((v, i) => Math.abs(v - (b[i] ?? NaN)))) : Infinity;
