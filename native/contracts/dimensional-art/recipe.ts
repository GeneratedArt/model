import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";

export type Rate = readonly [numerator: number, denominator: number];
type Axis = {
  readonly id: string;
  readonly role: "space" | "time" | "data";
  readonly unit: string;
  readonly domain: readonly [number, number];
};
type View =
  | { readonly method: "direct"; readonly axes: readonly string[] }
  | {
      readonly method: "orthographic" | "perspective";
      readonly axes: readonly string[];
      readonly depth: string;
      readonly eye: number | null;
    }
  | { readonly method: "section"; readonly normal: readonly number[]; readonly offset: number };
interface Port {
  readonly id: string;
  readonly type: "geometry" | "scalar" | "vector" | "event" | "audio";
  readonly axes: readonly string[];
  readonly channels: number;
  readonly limit: number;
}
export interface DimensionalRecipe {
  readonly version: 1;
  readonly recipe: string;
  readonly kind: "trajectory" | "image" | "volume" | "scene" | "polytope" | "field" | "audio";
  readonly axes: readonly Axis[];
  readonly orientation: "right-handed" | "top-left" | "none";
  readonly metric: "euclidean" | "none";
  readonly view: View | null;
  readonly camera: {
    readonly eye: readonly [number, number, number];
    readonly target: readonly [number, number, number];
  } | null;
  readonly viewport: readonly [width: number, height: number] | null;
  readonly lattice: readonly number[];
  readonly clock: {
    readonly origin: number;
    readonly ticks: number;
    readonly fps: Rate | null;
    readonly sampleRate: number | null;
    readonly audioChannels: readonly string[];
    readonly duration: Rate;
  };
  readonly precision: "f32" | "f64" | "integer";
  readonly streams: Readonly<Record<string, number>>;
  readonly ports: readonly Port[];
}
const id = /^[a-z][a-z0-9-]{0,31}$/u;
const dig = /^sha256:[a-f0-9]{64}$/u;
const integer = (n: number, low: number, high: number) =>
  Number.isSafeInteger(n) && low <= n && n <= high;
const closed = (v: unknown, spec: string) =>
  isPlainObject(v) &&
  Reflect.ownKeys(v).length === spec.split(" ").length &&
  spec.split(" ").every((key) => Object.hasOwn(v, key));
const finite = (n: number) => Number.isFinite(n) && Math.abs(n) <= 1e9;
const portTypes = ["geometry", "scalar", "vector", "event", "audio"] as const;
const spatialAxes = ["x", "y", "z", "w"];
const dimensions = {
  trajectory: 1,
  image: 2,
  volume: 3,
  scene: 3,
  polytope: 4,
  field: null,
  audio: 0,
};
function rational(r: Rate, ceiling: number) {
  if ((r.length as number) !== 2 || !integer(r[0], 1, ceiling) || !integer(r[1], 1, 1_000_000))
    throw new Error("invalid_rational");
  let [a, b] = r;
  while (b !== 0) [a, b] = [b, a % b];
  if (a !== 1) throw new Error("noncanonical_rational");
}
export function audioBoundary(frame: number, fps: Rate, sampleRate: number, origin = 0) {
  rational(fps, 120_000);
  if (
    !integer(frame, 0, 10_000_000) ||
    !integer(origin, 0, Number.MAX_SAFE_INTEGER) ||
    !integer(sampleRate, 8000, 384000)
  )
    throw new Error("invalid_clock");
  return BigInt(origin) + (BigInt(frame) * BigInt(fps[1]) * BigInt(sampleRate)) / BigInt(fps[0]);
}

export function inspectDimensionalRecipe(value: DimensionalRecipe, expected: string) {
  if (
    !closed(
      value,
      "version recipe kind axes orientation metric view camera viewport lattice clock precision streams ports",
    ) ||
    (value.version as unknown) !== 1 ||
    !dig.test(expected) ||
    value.recipe !== expected ||
    !Object.hasOwn(dimensions, value.kind) ||
    value.axes.length < 1 ||
    value.axes.length > 8 ||
    !["f32", "f64", "integer"].includes(value.precision)
  )
    throw new Error("invalid_recipe_companion");
  let role = 0,
    spatial = 0,
    time = 0;
  const ids = new Map<string, Axis["role"]>();
  for (const axis of value.axes) {
    const next = ["space", "time", "data"].indexOf(axis.role);
    if (
      !closed(axis, "id role unit domain") ||
      !id.test(axis.id) ||
      ids.has(axis.id) ||
      next < role ||
      (axis.domain.length as number) !== 2 ||
      !axis.domain.every(finite) ||
      axis.domain[0] >= axis.domain[1]
    )
      throw new Error("axis_order_or_domain");
    if (
      axis.role === "space" &&
      (axis.id !== spatialAxes[spatial++] || !["m", "px", "unit"].includes(axis.unit))
    )
      throw new Error("invalid_spatial_basis");
    if (axis.role === "time" && (axis.id !== "t" || axis.unit !== "s" || ++time !== 1))
      throw new Error("invalid_time_axis");
    if (
      axis.role === "data" &&
      (spatialAxes.includes(axis.id) || axis.id === "t" || !id.test(axis.unit))
    )
      throw new Error("ambiguous_data_axis");
    role = next;
    ids.set(axis.id, axis.role);
  }
  const required = dimensions[value.kind];
  if (
    (required !== null && spatial !== required) ||
    (value.kind === "field" && spatial > 4) ||
    value.orientation !==
      (spatial === 0 ? "none" : value.kind === "image" ? "top-left" : "right-handed") ||
    value.metric !== (spatial === 0 ? "none" : "euclidean")
  )
    throw new Error("invalid_spatial_basis");
  const { clock, viewport, view, camera } = value;
  if (
    !closed(clock, "origin ticks fps sampleRate audioChannels duration") ||
    !integer(clock.origin, 0, 1e9) ||
    !integer(clock.ticks, 1, 1_000_000) ||
    clock.audioChannels.length > 8 ||
    new Set(clock.audioChannels).size !== clock.audioChannels.length ||
    !clock.audioChannels.every((x) => id.test(x))
  )
    throw new Error("invalid_clock");
  rational(clock.duration, 1_000_000_000);
  if (clock.fps !== null) {
    rational(clock.fps, 120_000);
    if (
      time !== 1 ||
      clock.fps[0] / clock.fps[1] > 120 ||
      clock.fps[0] / clock.fps[1] < 1 ||
      BigInt(clock.ticks) * BigInt(clock.fps[1]) * BigInt(clock.duration[1]) !==
        BigInt(clock.fps[0]) * BigInt(clock.duration[0])
    )
      throw new Error("frame_duration_mismatch");
  }
  if (
    clock.sampleRate !== null &&
    (!integer(clock.sampleRate, 8000, 384000) || time !== 1 || clock.audioChannels.length === 0)
  )
    throw new Error("invalid_audio_clock");
  if (clock.sampleRate === null && clock.audioChannels.length !== 0)
    throw new Error("invalid_audio_clock");
  if (
    value.kind === "audio" &&
    (view !== null ||
      viewport !== null ||
      camera !== null ||
      clock.fps !== null ||
      clock.sampleRate === null ||
      spatial !== 0)
  )
    throw new Error("audio_has_spatial_controls");
  if (
    viewport !== null &&
    ((viewport.length as number) !== 2 ||
      !viewport.every((n) => integer(n, 1, 8192)) ||
      viewport[0] * viewport[1] > 16_777_216 ||
      spatial < 2)
  )
    throw new Error("invalid_viewport");
  if (
    camera !== null &&
    (!closed(camera, "eye target") ||
      spatial < 3 ||
      (camera.eye.length as number) !== 3 ||
      (camera.target.length as number) !== 3 ||
      ![...camera.eye, ...camera.target].every(finite) ||
      camera.eye.every((n, i) => n === camera.target[i]))
  )
    throw new Error("invalid_camera");
  if (view !== null) {
    if (view.method === "section") {
      if (
        !closed(view, "method normal offset") ||
        spatial < 3 ||
        view.normal.length !== spatial ||
        Math.abs(Math.hypot(...view.normal) - 1) > 1e-8 ||
        !finite(view.offset)
      )
        throw new Error("invalid_section");
    } else {
      if (
        !view.axes.every((axis) => ids.get(axis) === "space") ||
        view.axes.length === 0 ||
        view.axes.length > 3 ||
        new Set(view.axes).size !== view.axes.length ||
        view.axes.some((axis, i) => axis !== spatialAxes[i])
      )
        throw new Error("invalid_projection_axes");
      if (view.method === "direct") {
        if (!closed(view, "method axes") || view.axes.length !== spatial)
          throw new Error("implicit_projection");
      } else if (
        !closed(view, "method axes depth eye") ||
        spatial !== 4 ||
        view.axes.length !== 3 ||
        view.depth !== "w" ||
        !(view.method === "orthographic"
          ? view.eye === null
          : (view.method as unknown) === "perspective" &&
            view.eye !== null &&
            finite(view.eye) &&
            view.eye > 0)
      )
        throw new Error("invalid_projection");
    }
  }
  if (
    value.lattice.length > value.axes.length ||
    !value.lattice.every((n) => integer(n, 1, 512)) ||
    value.lattice.reduce((a, b) => a * b, 1) > 4_194_304
  )
    throw new Error("lattice_budget");
  const seeds = Object.entries(value.streams);
  if (
    !isPlainObject(value.streams) ||
    seeds.length > 16 ||
    seeds.some(([key, n]) => !id.test(key) || !integer(n, 0, 0xffffffff)) ||
    new Set(seeds.map(([, n]) => n)).size !== seeds.length
  )
    throw new Error("invalid_seed_streams");
  if (
    value.ports.length < 1 ||
    value.ports.length > 16 ||
    new Set(value.ports.map(({ id }) => id)).size !== value.ports.length
  )
    throw new Error("invalid_ports");
  let budget = 0;
  for (const p of value.ports) {
    if (
      !closed(p, "id type axes channels limit") ||
      !id.test(p.id) ||
      !portTypes.includes(p.type) ||
      !p.axes.every((a) => ids.has(a)) ||
      new Set(p.axes).size !== p.axes.length ||
      !integer(p.channels, 1, 8) ||
      !integer(p.limit, 1, 4_194_304) ||
      (p.type === "geometry" &&
        (p.channels !== spatial ||
          !p.axes.every((a) => ids.get(a) === "space") ||
          p.axes.length !== spatial)) ||
      (p.type === "event" && (p.channels !== 1 || p.axes.join() !== "t")) ||
      (p.type === "scalar" && p.channels !== 1) ||
      (p.type === "audio" &&
        (clock.sampleRate === null ||
          p.axes.join() !== "t" ||
          p.channels !== clock.audioChannels.length))
    )
      throw new Error("invalid_port");
    budget += p.limit * p.channels * (value.precision === "f64" ? 8 : 4);
  }
  if (budget > 64 * 1024 * 1024) throw new Error("port_memory_budget");
  const digest = structuredDigest("dimensional-art/v1/companion", value);
  return {
    digest,
    spatialAxes: spatial,
    bytes: budget,
    lossesForManifestV1: [
      "axis-roles",
      "field-ports",
      "sample-clock",
      ...(view?.method === "section" ? ["section-plane"] : []),
    ],
  };
}
