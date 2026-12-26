/**
 * An independent color model. Work happens in linear light with sRGB primaries. The
 * output is 8-bit sRGB. A comparison states both, because the same number means a
 * different color in each.
 */
export type Rgb = readonly [number, number, number];

export const WORKING_SPACE = "linear-srgb";
export const OUTPUT_SPACE = "srgb";

/** IEC 61966-2-1 transfer functions on 0 to 1. */
export const encodeSrgb = (v: number): number =>
  v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
export const decodeSrgb = (v: number): number =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const each = (c: Rgb, run: (v: number) => number): Rgb => [run(c[0]), run(c[1]), run(c[2])];

export type ToneMapping = "none" | "reinhard" | "aces-filmic";

/** Rows of S. Hill's fit of the ACES reference and output transforms. */
const ACES_IN = [
  [0.59719, 0.35458, 0.04823],
  [0.076, 0.90834, 0.01566],
  [0.0284, 0.13383, 0.83777],
] as const;
const ACES_OUT = [
  [1.60475, -0.53108, -0.07367],
  [-0.10208, 1.10813, -0.00605],
  [-0.00327, -0.07276, 1.07602],
] as const;
const apply = (m: readonly (readonly [number, number, number])[], c: Rgb): Rgb => {
  const row = (i: number) => {
    const [r, g, b] = m[i] ?? [0, 0, 0];
    return r * c[0] + g * c[1] + b * c[2];
  };
  return [row(0), row(1), row(2)];
};

export function toneMap(color: Rgb, how: ToneMapping, exposure: number): Rgb {
  if (how === "none") return color;
  if (how === "reinhard") return each(color, (v) => clamp((v * exposure) / (1 + v * exposure)));
  // Three.js divides exposure by 0.6 for this curve. That is its choice, not part of ACES.
  const fitted = each(
    apply(
      ACES_IN,
      each(color, (v) => (v * exposure) / 0.6),
    ),
    (v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081),
  );
  return each(apply(ACES_OUT, fitted), clamp);
}

/** Linear working color to the 8-bit value that should be on screen. */
export const toScreen = (linear: Rgb, how: ToneMapping = "none", exposure = 1): Rgb =>
  each(toneMap(linear, how, exposure), (v) => Math.round(255 * encodeSrgb(clamp(v))));

export const fromHex = (hex: number): Rgb =>
  each([(hex >> 16) & 255, (hex >> 8) & 255, hex & 255], (v) => decodeSrgb(v / 255));

/** Light leaving a matte surface, for one directional light and one ambient light. */
export const matte = (albedo: Rgb, sun: number, cosine: number, ambient: number): Rgb =>
  each(albedo, (v) => (v / Math.PI) * (sun * Math.max(0, cosine) + ambient));
