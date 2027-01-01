import { add, cross, dot, mul, sub, unit, type Vec3 } from "../../procedural-3d/src/vector.ts";
import type { Vec4 } from "../../four-space/src/space.ts";

const TAU = 2 * Math.PI;
const d4 = (a: Vec4, b: Vec4) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
const phase = (p: Vec4, t: number): Vec4 => {
  const c = Math.cos(t),
    s = Math.sin(t);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c, p[2] * c - p[3] * s, p[2] * s + p[3] * c];
};
export function hopf([a, b, c, d]: Vec4): Vec3 {
  return [2 * (a * c + b * d), 2 * (b * c - a * d), a * a + b * b - c * c - d * d];
}
export function lift(base: Vec3, previous?: Vec4) {
  if (
    (base.length as number) !== 3 ||
    !base.every(Number.isFinite) ||
    Math.abs(Math.hypot(...base) - 1) > 1e-8
  )
    throw new Error("invalid_base_sphere_point");
  const [x, y, z] = base;
  const r = Math.sqrt((1 + Math.abs(z)) / 2);
  const p: Vec4 = z >= 0 ? [r, 0, x / (2 * r), -y / (2 * r)] : [x / (2 * r), y / (2 * r), r, 0];
  if (previous === undefined) return p;
  if (
    (previous.length as number) !== 4 ||
    !previous.every(Number.isFinite) ||
    Math.abs(Math.hypot(...previous) - 1) > 1e-8
  )
    throw new Error("invalid_prior_lift");
  const re = d4(p, previous),
    im = d4(phase(p, Math.PI / 2), previous);
  return phase(p, Math.atan2(im, re));
}
export function fibre(
  base: Vec3,
  options: {
    readonly phase: number;
    readonly near: number;
    readonly error: number;
    readonly maxPoints: number;
    readonly prior?: Vec4;
    readonly pole?: "positive-w" | "negative-w";
  },
) {
  const { near, error, maxPoints, pole = "positive-w" } = options;
  if (
    !["positive-w", "negative-w"].includes(pole) ||
    !Number.isFinite(options.phase) ||
    Math.abs(options.phase) > 64 * Math.PI ||
    !Number.isFinite(near) ||
    near < 0.015 ||
    near > 0.2 ||
    !Number.isFinite(error) ||
    error < 0.00005 ||
    error > 0.1 ||
    !Number.isSafeInteger(maxPoints) ||
    maxPoints < 64 ||
    maxPoints > 4096
  )
    throw new Error("fibre_budget_or_control");
  const origin = phase(lift(base, options.prior), options.phase);
  const quarter = phase(origin, Math.PI / 2);
  // Clip in the phase domain at the selected W pole to avoid bridging the eye.
  const sign = pole === "positive-w" ? 1 : -1;
  const amplitude = Math.hypot(origin[3], quarter[3]),
    threshold = 1 - near;
  const clipped = amplitude > threshold;
  const center = Math.atan2(sign * quarter[3], sign * origin[3]);
  const excluded = clipped ? Math.acos(threshold / amplitude) : 0;
  const start = clipped ? center + excluded : 0,
    end = clipped ? center + TAU - excluded : TAU;
  const sample = (t: number) => {
    const p = phase(origin, t),
      scale = 1 / Math.max(near, 1 - sign * p[3]);
    const projected: Vec3 = [p[0] * scale, p[1] * scale, p[2] * scale];
    return { p, projected, t };
  };
  const slices = [sample(start)];
  function refine(a: ReturnType<typeof sample>, b: ReturnType<typeof sample>, depth: number) {
    const mid = sample((a.t + b.t) / 2);
    const deviation = Math.hypot(...sub(mid.projected, mul(add(a.projected, b.projected), 0.5)));
    if (deviation > error) {
      if (depth === 9) throw new Error("fibre_error_not_met");
      refine(a, mid, depth + 1);
      refine(mid, b, depth + 1);
    } else {
      if (slices.length >= maxPoints) throw new Error("fibre_point_ceiling");
      slices.push(b);
    }
  }
  for (let i = 0; i < 16; i++)
    refine(
      sample(start + ((end - start) * i) / 16),
      sample(start + ((end - start) * (i + 1)) / 16),
      0,
    );
  return { base, samples: slices, closed: !clipped, clipped, lift: origin };
}
export function closedLink(first: ReturnType<typeof fibre>, second: ReturnType<typeof fibre>) {
  if (!first.closed || !second.closed || Math.hypot(...sub(first.base, second.base)) < 1e-4)
    throw new Error("link_requires_distinct_closed_fibres");
  if (first.samples.length * second.samples.length > 1_000_000)
    throw new Error("link_work_ceiling");
  let sum = 0;
  for (let i = 1; i < first.samples.length; i++) {
    const a = first.samples[i - 1]?.projected,
      b = first.samples[i]?.projected;
    if (!a || !b) continue;
    const c = mul(add(a, b), 0.5),
      u = sub(b, a);
    for (let j = 1; j < second.samples.length; j++) {
      const p = second.samples[j - 1]?.projected,
        q = second.samples[j]?.projected;
      if (!p || !q) continue;
      const r = sub(c, mul(add(p, q), 0.5)),
        distance = Math.hypot(...r);
      if (distance < 1e-6) throw new Error("singular_link_integral");
      sum += dot(r, cross(u, sub(q, p))) / distance ** 3;
    }
  }
  return sum / (4 * Math.PI);
}

function around(value: Vec3, axis: Vec3, angle: number): Vec3 {
  return add(
    add(mul(value, Math.cos(angle)), mul(cross(axis, value), Math.sin(angle))),
    mul(axis, dot(axis, value) * (1 - Math.cos(angle))),
  );
}
export function ribbon(track: readonly Vec3[], width: number, closed: boolean, turns: number) {
  if (
    track.length < 4 ||
    track.length > 4096 ||
    !Number.isFinite(width) ||
    width <= 0 ||
    width > 1 ||
    !Number.isInteger(turns) ||
    Math.abs(turns) > 4 ||
    (closed && Math.hypot(...sub(track.at(-1) ?? [0, 0, 0], track[0] ?? [0, 0, 0])) > 1e-6)
  )
    throw new Error("invalid_ribbon");
  const n = track.length - 1;
  const tangents = track.map((p, i) => {
    const prev = track[i === 0 ? (closed ? n - 1 : 0) : i - 1] ?? p,
      next = track[i === n ? (closed ? 1 : n) : i + 1] ?? p;
    return unit(sub(next, prev));
  });
  const first = tangents[0] ?? [1, 0, 0];
  let side = unit(cross(first, Math.abs(first[1]) < 0.8 ? [0, 1, 0] : [1, 0, 0]));
  const sides: Vec3[] = [];
  for (const [i, t] of tangents.entries()) {
    if (i > 0) {
      const prior = tangents[i - 1] ?? first,
        r = cross(prior, t),
        sin = Math.hypot(...r),
        cos = dot(prior, t);
      if (sin < 1e-9 && cos < 0) throw new Error("ribbon_tangent_reversal");
      if (sin > 1e-9) side = unit(around(side, mul(r, 1 / sin), Math.atan2(sin, cos)));
    }
    sides.push(side);
  }
  const a = sides[0] ?? side,
    b = sides.at(-1) ?? side;
  const twist = closed ? Math.atan2(dot(first, cross(b, a)), dot(b, a)) : 0;
  return track.map((p, i) => {
    const direction = around(
      sides[i] ?? side,
      tangents[i] ?? first,
      ((twist + TAU * turns) * i) / n,
    );
    return { left: add(p, mul(direction, width / 2)), right: add(p, mul(direction, -width / 2)) };
  });
}
export function torusKnot(turns: number, winds: number, count: number) {
  if (
    !Number.isInteger(turns) ||
    !Number.isInteger(winds) ||
    turns < 2 ||
    winds < 2 ||
    turns > 7 ||
    winds > 7 ||
    !Number.isInteger(count) ||
    count < 64 ||
    count > 1024
  )
    throw new Error("invalid_knot");
  let a = turns,
    b = winds;
  while (b !== 0) [a, b] = [b, a % b];
  if (a !== 1) throw new Error("knot_requires_coprime_winds");
  return Array.from({ length: count + 1 }, (_, i): Vec3 => {
    const t = (i / count) * TAU,
      r = 1.1 + 0.32 * Math.cos(winds * t);
    return [r * Math.cos(turns * t), 0.32 * Math.sin(winds * t), r * Math.sin(turns * t)];
  });
}
