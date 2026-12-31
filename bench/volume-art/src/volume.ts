import { add, dot, mul, unit, type Vec3 } from "../../procedural-3d/src/vector.ts";
import { encodePng } from "../../browser/src/png.ts";
import { encodeSrgb } from "../../three/src/color.ts";

type Form = "slab" | "shells" | "gaussian" | "pulse";
export interface Field {
  readonly version: 1;
  readonly form: Form;
  readonly shape: readonly [number, number, number];
  readonly origin: Vec3;
  readonly spacing: Vec3;
  readonly tick: number;
  readonly period: number;
  readonly density: number;
}
export interface Grid {
  readonly field: Field;
  readonly values: Float32Array;
  readonly valid: Uint8Array;
}
const count = (f: Field) => f.shape[0] * f.shape[1] * f.shape[2];
const index = (x: number, y: number, z: number, [w, h]: Field["shape"]) => (z * h + y) * w + x;
const EPS = 1e-10;
const valid = (v: number, a: number, b: number) => Number.isFinite(v) && a <= v && v <= b;
export function validateField(f: Field, budget = 24 * 1024 * 1024) {
  if (
    (f.version as unknown) !== 1 ||
    !["slab", "shells", "gaussian", "pulse"].includes(f.form) ||
    (f.shape.length as number) !== 3 ||
    !f.shape.every((n) => Number.isInteger(n) && n >= 2 && n <= 160) ||
    (f.origin.length as number) !== 3 ||
    !f.origin.every((v) => valid(v, -100, 100)) ||
    (f.spacing.length as number) !== 3 ||
    !f.spacing.every((v) => valid(v, 0.001, 10)) ||
    !Number.isSafeInteger(f.tick) ||
    !Number.isSafeInteger(f.period) ||
    f.period < 1 ||
    f.period > 720 ||
    f.tick < 0 ||
    f.tick >= f.period ||
    !valid(f.density, 0, 8) ||
    !Number.isSafeInteger(budget) ||
    budget < 1 ||
    count(f) * 5 > budget
  )
    throw new Error("volume_budget_or_shape");
  return {
    bytes: count(f) * 5,
    max: f.origin.map(
      (x, i) => x + ((f.shape[i] ?? 1) - 1) * (f.spacing[i] ?? 0),
    ) as unknown as Vec3,
  };
}

function scalar(f: Field, x: number, y: number, z: number) {
  if (f.form === "slab") return f.density;
  const phase = (f.tick / f.period) * 2 * Math.PI;
  const u = (2 * x) / (f.shape[0] - 1) - 1,
    v = (2 * y) / (f.shape[1] - 1) - 1,
    w = (2 * z) / (f.shape[2] - 1) - 1;
  if (f.form === "pulse")
    return f.density * Math.exp(-6 * ((u - 0.46 * Math.sin(phase)) ** 2 + v * v + w * w));
  const r = Math.hypot(u, v, w);
  if (f.form === "shells")
    return (
      f.density * (Math.exp(-((r - 0.43) ** 2) * 160) + 0.5 * Math.exp(-((r - 0.76) ** 2) * 250))
    );
  return f.density * Math.exp(-4 * r * r);
}
export function generateGrid(f: Field, budget?: number): Grid {
  validateField(f, budget);
  const values = new Float32Array(count(f)),
    mask = new Uint8Array(count(f));
  mask.fill(1);
  const [nx, ny, nz] = f.shape;
  for (let z = 0; z < nz; z++)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) values[index(x, y, z, f.shape)] = scalar(f, x, y, z);
  return { field: structuredClone(f), values, valid: mask };
}

export function* streamBricks(
  f: Field,
  depth: number,
  signal: AbortSignal,
  budget = 24 * 1024 * 1024,
) {
  // Budget the declared logical volume and each allocation independently.
  validateField(f);
  const [nx, ny, nz] = f.shape;
  if (
    !Number.isSafeInteger(depth) ||
    depth < 2 ||
    depth > 32 ||
    !Number.isSafeInteger(budget) ||
    nx * ny * Math.min(nz, depth + 1) * 5 > budget
  )
    throw new Error("brick_budget");
  for (let start = 0; start < nz - 1; start += depth) {
    signal.throwIfAborted();
    const end = Math.min(nz, start + depth + 1),
      values = new Float32Array(nx * ny * (end - start)),
      valid = new Uint8Array(values.length);
    valid.fill(1);
    for (let z = start; z < end; z++) {
      signal.throwIfAborted();
      for (let y = 0; y < ny; y++)
        for (let x = 0; x < nx; x++) values[index(x, y, z - start, f.shape)] = scalar(f, x, y, z);
    }
    yield {
      start,
      end,
      tick: f.tick,
      shape: [nx, ny, end - start] as const,
      overlap: end < nz ? 1 : 0,
      values,
      valid,
    };
  }
}
function interpolate(grid: Grid, p: Vec3) {
  const { field: f } = grid;
  const axes = [0, 1, 2] as const;
  const ranges = axes.map((i) => {
    const u = Math.min(f.shape[i] - 1, Math.max(0, (p[i] - f.origin[i]) / f.spacing[i]));
    const i0 = Math.min(f.shape[i] - 2, Math.floor(u));
    return [i0, u - i0] as const;
  });
  const [a, b, c] = ranges;
  if (!a || !b || !c) throw new Error("invalid_lattice");
  let value = 0;
  for (const z of [0, 1])
    for (const y of [0, 1])
      for (const x of [0, 1]) {
        const weight =
          (x === 0 ? 1 - a[1] : a[1]) * (y === 0 ? 1 - b[1] : b[1]) * (z === 0 ? 1 - c[1] : c[1]);
        if (weight === 0) continue;
        const i = index(a[0] + x, b[0] + y, c[0] + z, f.shape);
        const density = grid.values[i];
        if (grid.valid[i] !== 1 || density === undefined || !valid(density, 0, 16)) return null;
        value += weight * density;
      }
  return value;
}
interface Ray {
  readonly origin: Vec3;
  readonly direction: Vec3;
}
interface Controls {
  readonly expectedTick: number;
  readonly step: number;
  readonly gain: number;
  readonly low: Vec3;
  readonly high: Vec3;
  readonly clip: { readonly normal: Vec3; readonly offset: number } | null;
  readonly earlyExit: boolean;
}
export function march(grid: Grid, ray: Ray, controls: Controls) {
  const { field: f } = grid,
    { max } = validateField(f);
  if (
    controls.expectedTick !== f.tick ||
    grid.values.length !== count(f) ||
    grid.valid.length !== count(f)
  )
    throw new Error("stale_or_missing_volume");
  if (
    !valid(controls.step, 0.001, 4) ||
    !valid(controls.gain, 0, 16) ||
    ![...controls.low, ...controls.high].every((v) => valid(v, 0, 1)) ||
    !ray.origin.every((v) => valid(v, -1000, 1000))
  )
    throw new Error("invalid_volume_controls");
  const direction = unit(ray.direction);
  let enter = 0,
    exit = Infinity,
    visits = 0;
  const color: [number, number, number] = [0, 0, 0];
  const empty = { status: "complete" as const, alpha: 0, color, visits };
  for (const axis of [0, 1, 2] as const) {
    const value = ray.origin[axis],
      d = direction[axis];
    if (Math.abs(d) < EPS) {
      if (value < f.origin[axis] || value > max[axis]) return empty;
    } else {
      const a = (f.origin[axis] - value) / d,
        b = (max[axis] - value) / d;
      enter = Math.max(enter, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
    }
  }
  if (controls.clip !== null) {
    const { normal, offset } = controls.clip;
    if (
      Math.abs(Math.hypot(...normal) - 1) > 1e-8 ||
      !normal.every(Number.isFinite) ||
      !valid(offset, -1000, 1000)
    )
      throw new Error("invalid_clip_plane");
    const rate = dot(normal, direction),
      distance = dot(normal, ray.origin) - offset;
    if (Math.abs(rate) < EPS) {
      if (distance < 0) return empty;
    } else if (rate > 0) enter = Math.max(enter, -distance / rate);
    else exit = Math.min(exit, -distance / rate);
  }
  if (exit <= enter) return empty;
  if (!Number.isFinite(exit) || Math.ceil((exit - enter) / controls.step) > 8192)
    throw new Error("volume_ray_budget");
  let alpha = 0;
  for (let start = enter; start < exit - EPS; start += controls.step) {
    const step = Math.min(controls.step, exit - start);
    const density = interpolate(grid, add(ray.origin, mul(direction, start + step / 2)));
    if (density === null)
      return { status: "incomplete" as const, color: null, alpha: null, visits };
    visits++;
    if (density === 0 || controls.gain === 0) continue;
    const opacity = -Math.expm1(-density * controls.gain * step);
    const contribution = (1 - alpha) * opacity,
      mix = Math.min(1, density);
    for (const i of [0, 1, 2] as const)
      color[i] += contribution * (controls.low[i] * (1 - mix) + controls.high[i] * mix);
    alpha += contribution;
    if (controls.earlyExit && 1 - alpha < 1e-5) break;
  }
  return { status: "complete" as const, color, alpha, visits };
}

export function slices(grid: Grid, levels: readonly number[], gpuQualified: boolean) {
  validateField(grid.field);
  const [nx, ny, nz] = grid.field.shape;
  if (
    levels.length < 1 ||
    levels.length > 12 ||
    levels.some((z) => !Number.isSafeInteger(z) || z < 0 || z >= nz)
  )
    throw new Error("slice_atlas_budget");
  const rgba = new Uint8Array(nx * ny * levels.length * 4);
  let pixel = 0;
  for (const z of levels)
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        const i = index(x, y, z, grid.field.shape),
          density = grid.values[i];
        if (grid.valid[i] !== 1 || density === undefined || !valid(density, 0, 16))
          rgba.set([230, 37, 110, 255], pixel * 4);
        else {
          const t = encodeSrgb(Math.min(1, density / 2));
          rgba.set([Math.round(t * 122), Math.round(t * 211), Math.round(t * 170), 255], pixel * 4);
        }
        pixel++;
      }
  return {
    png: encodePng({ width: nx, height: ny * levels.length, rgba }),
    levels: [...levels],
    tick: grid.field.tick,
    path: gpuQualified ? "cpu-reference" : "slice-fallback",
    gpuExecution: null,
  };
}
