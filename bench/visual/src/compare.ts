import { structuredDigest } from "@generatedart/contracts";
import { type Infer, int, num, obj } from "@generatedart/evaluation-protocol";
import { deltaE2000, srgbToLab } from "./color.ts";
import type { DecodedPng, Raster } from "./png.ts";

/** Declared before measuring and pinned by digest, so a limit cannot follow a result. */
export const tolerances = obj({
  /** A pixel has changed when any channel differs by more than this. */
  channel: int(0, 255),
  maxChangedRatio: num(0, 1),
  /** Size of the largest connected changed area. Catches a small defect in a large image. */
  maxRegionPixels: int(0),
  minMeanSsim: num(-1, 1),
  minWindowSsim: num(-1, 1),
  maxDeltaE95: num(0, 100),
  maxDeltaE: num(0, 100),
});
export type Tolerances = Infer<typeof tolerances>;
export const tolerancesDigest = (t: Tolerances) => structuredDigest("visual-tolerances/v1", t);

export const EXACT: Tolerances = {
  channel: 0,
  maxChangedRatio: 0,
  maxRegionPixels: 0,
  minMeanSsim: 1,
  minWindowSsim: 1,
  maxDeltaE95: 0,
  maxDeltaE: 0,
};

/** `not_valid`: the measure has no meaning for this pair. It is not a pass. */
export type Status = "pass" | "fail" | "not_valid";

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: number;
}

export interface Comparison {
  tolerancesDigest: string;
  sameBytes: boolean;
  samePixels: boolean;
  geometry: {
    status: Status;
    reference: [number, number];
    candidate: [number, number];
    /** The whole-image move that explains most of the difference, if one does. */
    shift: { dx: number; dy: number } | null;
  };
  pixels: {
    status: Status;
    changed: number;
    ratio: number;
    maxChannelDelta: number;
    /** Largest first. */
    regions: Region[];
  } | null;
  perceptual: { status: Status; meanSsim: number; minWindowSsim: number } | null;
  color: {
    status: Status;
    reason: string | null;
    mean: number | null;
    p95: number | null;
    max: number | null;
  };
}

const WINDOW = 8;
const MAX_REGIONS = 20;

/** Coverage-weighted luma on one background, so transparency differences show up. */
function luma(image: Raster, background: number): Float64Array {
  const out = new Float64Array(image.width * image.height);
  for (let i = 0; i < out.length; i++) {
    const [r = 0, g = 0, b = 0, a = 0] = image.data.subarray(i * 4, i * 4 + 4);
    out[i] = ((0.299 * r + 0.587 * g + 0.114 * b) * a + background * (255 - a)) / 255;
  }
  return out;
}

function ssim(a: Float64Array, b: Float64Array, width: number, height: number) {
  const [c1, c2] = [(0.01 * 255) ** 2, (0.03 * 255) ** 2];
  const starts = (size: number) => {
    const last = Math.max(0, size - WINDOW);
    const list: number[] = [];
    for (let s = 0; s < last; s += WINDOW / 2) list.push(s);
    return [...list, last];
  };
  let sum = 0;
  let windows = 0;
  let min = 1;
  for (const y0 of starts(height)) {
    for (const x0 of starts(width)) {
      let [n, sa, sb, saa, sbb, sab] = [0, 0, 0, 0, 0, 0];
      for (let y = y0; y < Math.min(y0 + WINDOW, height); y++) {
        for (let x = x0; x < Math.min(x0 + WINDOW, width); x++) {
          const p = a[y * width + x] ?? 0;
          const q = b[y * width + x] ?? 0;
          n += 1;
          sa += p;
          sb += q;
          saa += p * p;
          sbb += q * q;
          sab += p * q;
        }
      }
      const [ma, mb] = [sa / n, sb / n];
      const [va, vb, cov] = [saa / n - ma * ma, sbb / n - mb * mb, sab / n - ma * mb];
      const value =
        ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
      sum += value;
      windows += 1;
      min = Math.min(min, value);
    }
  }
  return { mean: sum / windows, min };
}

function findRegions(changed: Uint8Array, width: number, height: number): Region[] {
  const regions: Region[] = [];
  const stack: number[] = [];
  for (let start = 0; start < changed.length; start++) {
    if (changed[start] !== 1) continue;
    let [left, right, top, bottom, pixels] = [width, 0, height, 0, 0];
    stack.push(start);
    changed[start] = 2;
    for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
      const x = at % width;
      const y = (at - x) / width;
      pixels += 1;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (changed[next] === 1) {
            changed[next] = 2;
            stack.push(next);
          }
        }
      }
    }
    regions.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels });
  }
  return regions.sort((a, b) => b.pixels - a.pixels);
}

const MAX_SHIFT = 3;

/** A move that removes at least 90% of the mean difference. */
function findShift(a: Float64Array, b: Float64Array, width: number, height: number) {
  if (Math.min(width, height) <= 4 * MAX_SHIFT) return null;
  const error = (dx: number, dy: number) => {
    let sum = 0;
    for (let y = MAX_SHIFT; y < height - MAX_SHIFT; y++) {
      for (let x = MAX_SHIFT; x < width - MAX_SHIFT; x++) {
        sum += Math.abs((a[y * width + x] ?? 0) - (b[(y + dy) * width + x + dx] ?? 0));
      }
    }
    return sum;
  };
  const still = error(0, 0);
  let best = { dx: 0, dy: 0, value: still };
  for (let dy = -MAX_SHIFT; dy <= MAX_SHIFT; dy++) {
    for (let dx = -MAX_SHIFT; dx <= MAX_SHIFT; dx++) {
      const value = error(dx, dy);
      if (value < best.value) best = { dx, dy, value };
    }
  }
  return best.value <= still * 0.1 && still > 0 ? { dx: best.dx, dy: best.dy } : null;
}

/** Lab colour of one pixel drawn on a grey page. */
const over = (pixel: Uint8Array, background: number) => {
  const [r = 0, g = 0, b = 0, a = 0] = pixel;
  const mix = (c: number) => Math.round((c * a + background * (255 - a)) / 255);
  return srgbToLab(mix(r), mix(g), mix(b));
};

/** sRGB, or untagged, which browsers draw as sRGB. */
const isSrgb = (p: DecodedPng) => p.profile === "srgb" || p.profile === "untagged";

export function compareImages(
  reference: DecodedPng,
  candidate: DecodedPng,
  limits: Tolerances,
): Comparison {
  const { width, height } = reference;
  const base = {
    tolerancesDigest: tolerancesDigest(tolerances.check(limits, "")),
    sameBytes: reference.encodedDigest === candidate.encodedDigest,
    samePixels:
      reference.pixelDigest === candidate.pixelDigest && reference.profile === candidate.profile,
  };
  const sizes = {
    reference: [width, height] as [number, number],
    candidate: [candidate.width, candidate.height] as [number, number],
  };
  if (candidate.width !== width || candidate.height !== height) {
    // Resizing to compare would hide the defect, so nothing further is measured.
    return {
      ...base,
      geometry: { status: "fail", ...sizes, shift: null },
      pixels: null,
      perceptual: null,
      color: { status: "not_valid", reason: "size_differs", mean: null, p95: null, max: null },
    };
  }

  const count = width * height;
  const mask = new Uint8Array(count);
  const deltas: number[] = [];
  const colorValid = isSrgb(reference) && isSrgb(candidate);
  let changed = 0;
  let maxChannelDelta = 0;
  for (let i = 0; i < count; i++) {
    const p = reference.data.subarray(i * 4, i * 4 + 4);
    const q = candidate.data.subarray(i * 4, i * 4 + 4);
    const [pa = 0, qa = 0] = [p[3], q[3]];
    if (pa === 0 && qa === 0) continue;
    let delta = 0;
    for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs((p[c] ?? 0) - (q[c] ?? 0)));
    if (delta === 0) continue;
    maxChannelDelta = Math.max(maxChannelDelta, delta);
    if (delta > limits.channel) {
      mask[i] = 1;
      changed += 1;
    }
    if (colorValid) {
      // What a viewer sees of a translucent pixel depends on the page, so the worse of two counts.
      const on = (background: number) => deltaE2000(over(p, background), over(q, background));
      deltas.push(pa === 255 && qa === 255 ? on(255) : Math.max(on(255), on(0)));
    }
  }
  const regions = findRegions(mask, width, height);
  const ratio = changed / count;

  const [whiteA, whiteB] = [luma(reference, 255), luma(candidate, 255)];
  let similarity = ssim(whiteA, whiteB, width, height);
  if (reference.hasTransparency || candidate.hasTransparency) {
    const dark = ssim(luma(reference, 0), luma(candidate, 0), width, height);
    similarity = {
      mean: Math.min(similarity.mean, dark.mean),
      min: Math.min(similarity.min, dark.min),
    };
  }

  let color: Comparison["color"];
  if (!colorValid) {
    // Bytes under different profiles are different colours. Comparing them would mislead.
    color = {
      status: "not_valid",
      reason: reference.profile === candidate.profile ? "profile_not_srgb" : "profile_differs",
      mean: null,
      p95: null,
      max: null,
    };
  } else {
    deltas.sort((a, b) => a - b);
    // Unchanged pixels count as zero without being stored.
    const rank = Math.ceil(count * 0.95) - 1 - (count - deltas.length);
    const p95 = rank < 0 ? 0 : (deltas[rank] ?? 0);
    const max = deltas.at(-1) ?? 0;
    color = {
      status: p95 <= limits.maxDeltaE95 && max <= limits.maxDeltaE ? "pass" : "fail",
      reason: null,
      mean: deltas.reduce((sum, d) => sum + d, 0) / count,
      p95,
      max,
    };
  }

  const shift = changed > 0 ? findShift(whiteA, whiteB, width, height) : null;
  return {
    ...base,
    geometry: { status: shift === null ? "pass" : "fail", ...sizes, shift },
    pixels: {
      status:
        ratio <= limits.maxChangedRatio && (regions[0]?.pixels ?? 0) <= limits.maxRegionPixels
          ? "pass"
          : "fail",
      changed,
      ratio,
      maxChannelDelta,
      regions: regions.slice(0, MAX_REGIONS),
    },
    perceptual: {
      status:
        similarity.mean >= limits.minMeanSsim - 1e-12 &&
        similarity.min >= limits.minWindowSsim - 1e-12
          ? "pass"
          : "fail",
      meanSsim: similarity.mean,
      minWindowSsim: similarity.min,
    },
    color,
  };
}
