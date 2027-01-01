import { structuredDigest } from "../../contracts/src/index.ts";
import {
  linearToSrgb,
  oklab,
  sourceOver,
  srgbToLinear,
  type Rgba,
  type Triple,
} from "../../../knowledge/creative/src/examples/graphics.ts";

export type Display = "srgb" | "display-p3";
type Arc = "shorter" | "increasing" | "decreasing";
interface Stop {
  readonly at: number;
  readonly l: number;
  readonly c: number;
  readonly h: number | null;
  readonly alpha: number;
}
export interface Palette {
  readonly version: 1;
  readonly kind: "sequential" | "diverging" | "categorical" | "cyclic" | "expressive";
  readonly arc: Arc;
  readonly stops: readonly Stop[];
  readonly swatchLock: string | null;
}
const finite = (x: number, min: number, max: number) => Number.isFinite(x) && x >= min && x <= max;
const wrap = (n: number, p: number) => ((n % p) + p) % p;
export function validatePalette(p: Palette) {
  if (
    (p.version as unknown) !== 1 ||
    !["sequential", "diverging", "categorical", "cyclic", "expressive"].includes(p.kind) ||
    !["shorter", "increasing", "decreasing"].includes(p.arc) ||
    p.stops.length < 2 ||
    p.stops.length > 24 ||
    p.stops[0]?.at !== 0 ||
    p.stops.at(-1)?.at !== 1 ||
    (p.swatchLock !== null && !/^sha256:[a-f0-9]{64}$/u.test(p.swatchLock))
  )
    throw new Error("invalid_palette");
  for (const [i, s] of p.stops.entries()) {
    if (
      !finite(s.at, 0, 1) ||
      !finite(s.l, 0, 1) ||
      !finite(s.c, 0, 0.5) ||
      !finite(s.alpha, 0, 1) ||
      (s.c === 0 ? s.h !== null : s.h === null || !finite(s.h, 0, 359.9999999)) ||
      (i > 0 && s.at <= (p.stops[i - 1]?.at ?? 1))
    )
      throw new Error("invalid_colour_stop");
    if (p.kind === "sequential" && i > 0 && s.l < (p.stops[i - 1]?.l ?? 1))
      throw new Error("nonmonotone_lightness");
  }
  if (p.kind === "cyclic") {
    const a = p.stops[0],
      b = p.stops.at(-1);
    if (!b || a.l !== b.l || a.c !== b.c || a.h !== b.h || a.alpha !== b.alpha)
      throw new Error("open_palette_seam");
  }
  const digest = structuredDigest("field-colour/v1/swatches", p.stops);
  if (p.swatchLock !== null && p.swatchLock !== digest) throw new Error("locked_palette_changed");
  return digest;
}
function hue(from: number | null, to: number | null, t: number, arc: Arc) {
  if (from === null || to === null) return from ?? to;
  let d = wrap(to - from, 360);
  if ((arc === "decreasing" && d !== 0) || (arc === "shorter" && d > 180)) d -= 360;
  return wrap(from + d * t, 360);
}
function sampleStops(p: Palette, value: number): Stop {
  const x = p.kind === "cyclic" ? wrap(value, 1) : value;
  if (!finite(x, 0, 1)) throw new Error("invalid_palette_position");
  const hi = p.stops.findIndex(({ at }) => at >= x),
    b = p.stops[hi],
    a = p.stops[hi - 1];
  if (b === undefined) throw new Error("invalid_palette_position");
  if (a === undefined || b.at === x) return b;
  if (p.kind === "categorical") return a;
  const t = (x - a.at) / (b.at - a.at);
  return {
    at: x,
    l: a.l + (b.l - a.l) * t,
    c: a.c + (b.c - a.c) * t,
    h: hue(a.h, b.h, t, p.arc),
    alpha: a.alpha + (b.alpha - a.alpha) * t,
  };
}
export function lookup(p: Palette, value: number) {
  validatePalette(p);
  return sampleStops(p, value);
}
export function labToLinear([l, a, b]: Triple): Triple {
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
    -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
    -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
  ];
}
function target([r, g, b]: Triple, display: Display): Triple {
  if (display === "srgb") return [r, g, b];
  return [
    0.8224619687 * r + 0.1775380313 * g,
    0.0331941989 * r + 0.9668058011 * g,
    0.0170826307 * r + 0.0723974407 * g + 0.9105199286 * b,
  ];
}
const inGamut = (rgb: Triple) => rgb.every((v) => v >= -1e-8 && v <= 1.00000001);
const lch = (l: number, c: number, h: number) =>
  labToLinear([l, c * Math.cos((h / 180) * Math.PI), c * Math.sin((h / 180) * Math.PI)]);
export function swatch(s: Stop, display: Display) {
  if (
    !["srgb", "display-p3"].includes(display) ||
    !finite(s.l, 0, 1) ||
    !finite(s.c, 0, 0.5) ||
    !finite(s.alpha, 0, 1) ||
    (s.h !== null && !finite(s.h, 0, 360))
  )
    throw new Error("invalid_colour_swatch");
  const raw = target(lch(s.l, s.c, s.h ?? 0), display);
  let min = 0,
    max = s.c;
  const mapped = !inGamut(raw);
  if (mapped)
    for (let i = 0; i < 24; i++) {
      const c = (min + max) / 2;
      if (inGamut(target(lch(s.l, c, s.h ?? 0), display))) min = c;
      else max = c;
    }
  const rgb = mapped ? target(lch(s.l, min, s.h ?? 0), display) : raw;
  const [r, g, b] = rgb.map((v) => Math.max(0, Math.min(1, v))) as unknown as Triple;
  return {
    bytes: [r, g, b].map((x) => Math.round(linearToSrgb(x) * 255)),
    linear: [r, g, b, s.alpha] as Rgba,
    display,
    mapped,
    chroma: mapped ? min : s.c,
  };
}
export function composite(
  source: Rgba,
  ground: Rgba,
  mode: "linear-light" | "encoded-compatibility",
) {
  if (
    !["linear-light", "encoded-compatibility"].includes(mode) ||
    ![...source, ...ground].every((v) => finite(v, 0, 1))
  )
    throw new Error("invalid_composite");
  const convert = ([r, g, b, a]: Rgba): Rgba =>
    mode === "linear-light"
      ? [srgbToLinear(r) * a, srgbToLinear(g) * a, srgbToLinear(b) * a, a]
      : [r * a, g * a, b * a, a];
  const [r, g, b, a] = sourceOver(convert(source), convert(ground));
  const channels = a === 0 ? [0, 0, 0] : [r / a, g / a, b / a];
  return [
    ...channels.map((x) => Math.round((mode === "linear-light" ? linearToSrgb(x) : x) * 255)),
    Math.round(a * 255),
  ];
}
/** Convert an encoded sRGB or Display P3 sample to linear sRGB primaries for Oklab. */
export function toWorkingRgb([r, g, b]: Triple, display: Display): Triple {
  if (!["srgb", "display-p3"].includes(display) || ![r, g, b].every((v) => finite(v, 0, 1)))
    throw new Error("invalid_display_sample");
  const [x, y, z] = [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)] as const;
  if (display === "srgb") return [x, y, z];
  return [
    1.2249401763 * x - 0.2249401763 * y,
    -0.0420569547 * x + 1.0420569547 * y,
    -0.0196375546 * x - 0.0786360456 * y + 1.0982736001 * z,
  ];
}

export function compareAppearance(a: Rgba, b: Rgba, display: Display = "srgb") {
  const rgb = ([r, g, b]: Rgba): Triple => toWorkingRgb([r, g, b], display);
  const p = oklab(rgb(a)),
    q = oklab(rgb(b));
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}
export interface FieldValue {
  readonly phase: number;
  readonly magnitude: number | null;
  readonly uncertainty: number;
}
export function fieldColour(
  p: Palette,
  values: readonly FieldValue[],
  display: Display,
  ids: { readonly geometry: string; readonly inputs: string },
  showUncertainty: boolean,
) {
  if (
    values.length > 16384 ||
    !["srgb", "display-p3"].includes(display) ||
    p.kind !== "cyclic" ||
    ![ids.geometry, ids.inputs].every((s) => /^sha256:[a-f0-9]{64}$/u.test(s))
  )
    throw new Error("invalid_colour_field");
  const swatches = validatePalette(p);
  const samples = values.map((v) => {
    if (
      !finite(v.phase, -1e6, 1e6) ||
      !finite(v.uncertainty, 0, 1) ||
      (v.magnitude !== null && !finite(v.magnitude, 0, 1))
    )
      throw new Error("invalid_field_value");
    const overlay = showUncertainty && v.uncertainty >= 0.5 ? "hatch" : "clear";
    if (v.magnitude === null) return { state: "missing", overlay: "dashed-outline", color: null };
    if (v.magnitude === 0)
      return {
        state: "zero",
        overlay,
        color: swatch({ at: 0, l: 0.22, c: 0, h: null, alpha: 1 }, display),
      };
    const phase = sampleStops(p, v.phase);
    const color = swatch({ ...phase, l: 0.32 + 0.55 * v.magnitude }, display);
    return { state: color.mapped ? "gamut-mapped" : "defined", overlay, color };
  });
  return {
    samples,
    ...ids,
    swatches,
    legend: "phase-hue magnitude-lightness uncertainty-pattern",
    proofIntent: display,
    printProfile: null,
  };
}

export function interference(width: number, height: number, tick: number, period: number) {
  if (
    ![width, height, tick, period].every(Number.isSafeInteger) ||
    !finite(width, 1, 128) ||
    !finite(height, 1, 128) ||
    width * height > 16384 ||
    !finite(period, 8, 720) ||
    !finite(tick, 0, 72000)
  )
    throw new Error("invalid_field_clock_or_size");
  const phase = (2 * Math.PI * (tick % period)) / period;
  return Array.from({ length: width * height }, (_, i): FieldValue => {
    const x = ((i % width) + 0.5) / width,
      y = (Math.floor(i / width) + 0.5) / height;
    const a = 0.5 * (Math.sin(4 * Math.PI * x + phase) + Math.sin(6 * Math.PI * y - phase));
    return { phase: x + a * 0.25, magnitude: Math.abs(a), uncertainty: 1 - Math.abs(a) };
  });
}
export function contrastRatio(first: Triple, second: Triple) {
  if (![...first, ...second].every((v) => finite(v, 0, 1)))
    throw new Error("invalid_contrast_input");
  const lum = ([r, g, b]: Triple) =>
    0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
  const a = lum(first),
    b = lum(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
