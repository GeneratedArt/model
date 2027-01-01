import { structuredDigest } from "../../contracts/src/index.ts";
import {
  fieldColour,
  swatch,
  validatePalette,
  type Display,
  type FieldValue,
  type Palette,
} from "./palette.ts";

import {
  linearToSrgb,
  sourceOver,
  type Rgba,
} from "../../../knowledge/creative/src/examples/graphics.ts";

type Scheme = "analogous" | "opposed" | "cyclic";
type Study = "gradient" | "texture" | "interference";
const wrap = (n: number) => ((n % 360) + 360) % 360;

export function studyPalette(scheme: Scheme, hue: number, chroma: number, locked = false): Palette {
  if (
    !["analogous", "opposed", "cyclic"].includes(scheme) ||
    !Number.isFinite(hue) ||
    hue < 0 ||
    hue >= 360 ||
    !Number.isFinite(chroma) ||
    chroma < 0 ||
    chroma > 0.5
  )
    throw new Error("invalid_study_palette");
  const stop = (at: number, l: number, degrees: number) => ({
    at,
    l,
    c: chroma,
    h: chroma === 0 ? null : wrap(hue + degrees),
    alpha: 1,
  });
  const stops =
    scheme === "analogous"
      ? [stop(0, 0.42, -28), stop(0.5, 0.58, 0), stop(1, 0.76, 28)]
      : scheme === "opposed"
        ? [stop(0, 0.54, 0), { at: 0.5, l: 0.82, c: 0, h: null, alpha: 1 }, stop(1, 0.54, 180)]
        : [stop(0, 0.64, 0), stop(1 / 3, 0.64, 120), stop(2 / 3, 0.64, 240), stop(1, 0.64, 0)];
  const p: Palette = {
    version: 1,
    kind: scheme === "analogous" ? "sequential" : scheme === "opposed" ? "diverging" : "cyclic",
    arc: scheme === "cyclic" ? "increasing" : "shorter",
    stops,
    swatchLock: null,
  };
  return locked ? { ...p, swatchLock: validatePalette(p) } : p;
}

export interface FieldStudy {
  readonly version: 1;
  readonly style: Study;
  readonly width: number;
  readonly height: number;
  readonly frame: number;
  readonly period: number;
  readonly readings?: readonly (number | null)[];
}

/** Time is a rational position on the loop. Optional independent readings govern lightness. */
export function fieldStudy(spec: FieldStudy, palette: Palette, display: Display) {
  const { width, height, style, frame, period, readings } = spec;
  if (
    (spec.version as unknown) !== 1 ||
    !["gradient", "texture", "interference"].includes(style) ||
    ![width, height, frame, period].every(Number.isSafeInteger) ||
    width < 1 ||
    height < 1 ||
    width > 128 ||
    height > 128 ||
    frame < 0 ||
    frame > 1_000_000 ||
    period < 2 ||
    period > 720 ||
    (readings !== undefined && readings.length !== width * height)
  )
    throw new Error("invalid_field_study");
  const phase = (frame % period) / period;
  const values = Array.from({ length: width * height }, (_, i): FieldValue => {
    const x = ((i % width) + 0.5) / width;
    const y = (Math.floor(i / width) + 0.5) / height;
    const warp =
      style === "gradient"
        ? 0
        : style === "texture"
          ? (((i % width) * 3 + Math.floor(i / width) * 5) % 7) / 28
          : (Math.sin((2 * x + phase) * Math.PI * 2) + Math.cos((2 * y - phase) * Math.PI * 2)) / 8;
    return {
      phase: x + phase + warp,
      magnitude: readings === undefined ? 0.25 + 0.5 * y : (readings[i] ?? null),
      uncertainty: Math.min(1, Math.abs(warp) * 4),
    };
  });
  const ids = {
    geometry: structuredDigest("field-study/v1/grid", { width, height, style }),
    inputs: structuredDigest("field-study/v1/inputs", { phase, readings: readings ?? null }),
  };
  const rendered = fieldColour(palette, values, display, ids, true);
  return {
    ...rendered,
    ids,
    grid: { width, height },
    gamutMask: rendered.samples.map((sample) => sample.color?.mapped === true),
    values,
    evidenceClass: "synthetic" as const,
  };
}

/** Composite two registered fields using premultiplied samples in the declared linear primaries. */
export function layerStudies(
  bottom: ReturnType<typeof fieldStudy>,
  top: ReturnType<typeof fieldStudy>,
  opacity: number,
) {
  if (
    !Number.isFinite(opacity) ||
    opacity < 0 ||
    opacity > 1 ||
    bottom.proofIntent !== top.proofIntent ||
    bottom.grid.width !== top.grid.width ||
    bottom.grid.height !== top.grid.height ||
    bottom.samples.length !== top.samples.length
  )
    throw new Error("unregistered_colour_layers");
  const premultiply = (sample: Rgba | undefined, weight: number): Rgba => {
    if (sample === undefined) return [0, 0, 0, 0];
    const a = sample[3] * weight;
    return [sample[0] * a, sample[1] * a, sample[2] * a, a];
  };
  return {
    display: bottom.proofIntent,
    samples: bottom.samples.map((ground, i) => {
      const over = top.samples[i];
      const linear = sourceOver(
        premultiply(over?.color?.linear, opacity),
        premultiply(ground.color?.linear, 1),
      );
      const [r, g, b, a] = linear;
      const encoded = [r, g, b].map((v) =>
        a === 0 ? 0 : Math.round(linearToSrgb(Math.min(1, v / a)) * 255),
      );
      return {
        premultiplied: linear,
        bytes: [...encoded, Math.round(a * 255)],
        missing: [ground.state === "missing", over?.state === "missing"],
      };
    }),
  };
}

/** A geometric reflectance mixture for pigment-styled studies. No spectral or print profile is implied. */
export function pigmentPreview(
  first: Palette,
  second: Palette,
  proportion: number,
  display: Display,
) {
  if (!Number.isFinite(proportion) || proportion < 0 || proportion > 1)
    throw new Error("invalid_pigment_proportion");
  validatePalette(first);
  validatePalette(second);
  const left = first.stops[0],
    right = second.stops[0];
  if (left === undefined || right === undefined) throw new Error("missing_pigment_swatch");
  const a = swatch(left, display);
  const b = swatch(right, display);
  if (a.linear[3] !== 1 || b.linear[3] !== 1) throw new Error("pigment_requires_opaque_swatches");
  const reflectance = a.linear.slice(0, 3).map((value, i) => {
    const paired = b.linear[i] ?? 0;
    if (proportion === 0) return value;
    if (proportion === 1) return paired;
    return value ** (1 - proportion) * paired ** proportion;
  });
  return {
    model: "rgb-geometric-reflectance-preview" as const,
    display,
    reflectance,
    printProfile: null,
  };
}
