import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { rasterDigest } from "../../../packages/artwork-manifest/src/index.ts";
import { decodePng, type Raster } from "../../browser/src/png.ts";
import { compareAppearance, toWorkingRgb } from "../../../packages/field-colour/src/palette.ts";

import { oklab, type Triple } from "../../../knowledge/creative/src/examples/graphics.ts";
import { pngProfile } from "./png-profile.ts";

export interface Surface {
  readonly width: number;
  readonly height: number;
  readonly profile: "srgb" | "display-p3";
  readonly iccDigest: string | null;
  readonly alpha: "straight" | "opaque";
  readonly frame: number;
}
interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface Policy {
  readonly version: 1;
  readonly channelDelta: number;
  readonly changedShare: number;
  readonly maxOklab: number;
  readonly minSsim: number;
  readonly matte?: "black" | "white";
}
export interface Review {
  readonly reviewer: string;
  readonly independent: boolean;
  readonly seconds: number;
  readonly preference: "reference" | "sample" | "neither";
  readonly veto: boolean;
}
const finite = (n: number, lo: number, hi: number) => Number.isFinite(n) && n >= lo && n <= hi;
export function fingerprint(encoded: Uint8Array, surface: Surface) {
  if (
    encoded.length < 33 ||
    encoded.length > 16 * 1024 * 1024 ||
    !Number.isSafeInteger(surface.width) ||
    !Number.isSafeInteger(surface.height) ||
    surface.width < 1 ||
    surface.height < 1 ||
    surface.width * surface.height > 1_048_576 ||
    !["srgb", "display-p3"].includes(surface.profile) ||
    !["straight", "opaque"].includes(surface.alpha) ||
    !Number.isSafeInteger(surface.frame) ||
    surface.frame < 0 ||
    (surface.iccDigest !== null && !/^sha256:[a-f0-9]{64}$/u.test(surface.iccDigest))
  )
    throw new Error("invalid_visual_surface");
  const dimensions = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  if (
    dimensions.getUint32(8) !== 13 ||
    dimensions.getUint32(12) !== 0x49484452 ||
    dimensions.getUint32(16) !== surface.width ||
    dimensions.getUint32(20) !== surface.height
  )
    throw new Error("render_size_mismatch");
  const tagged = pngProfile(encoded);
  if (
    (tagged.kind === "icc" && tagged.digest !== surface.iccDigest) ||
    (tagged.kind !== "icc" && surface.iccDigest !== null) ||
    ((tagged.kind === "srgb" || tagged.kind === "display-p3") && tagged.kind !== surface.profile)
  )
    throw new Error("visual_profile_mismatch");
  const image = decodePng(encoded);
  if (image.width !== surface.width || image.height !== surface.height)
    throw new Error("render_size_mismatch");
  if (surface.alpha === "opaque" && image.rgba.some((value, at) => at % 4 === 3 && value !== 255))
    throw new Error("unexpected_alpha");
  return {
    image,
    encoded: sha256(encoded),
    pixels: rasterDigest(image.width, image.height, image.rgba),
    surface: { ...surface },
    tagged,
  };
}

function color(image: Raster, at: number): readonly [number, number, number, number] {
  return [
    (image.rgba[at] ?? 0) / 255,
    (image.rgba[at + 1] ?? 0) / 255,
    (image.rgba[at + 2] ?? 0) / 255,
    (image.rgba[at + 3] ?? 0) / 255,
  ];
}
function luma([r, g, b, a]: ReturnType<typeof color>) {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) * a;
}
export function compareVisual(
  reference: ReturnType<typeof fingerprint>,
  sample: ReturnType<typeof fingerprint>,
  policy: Policy,
) {
  if (
    (policy.version as unknown) !== 1 ||
    !Number.isInteger(policy.channelDelta) ||
    !finite(policy.channelDelta, 0, 255) ||
    !finite(policy.changedShare, 0, 1) ||
    !finite(policy.maxOklab, 0, 2) ||
    !finite(policy.minSsim, 0, 1) ||
    (policy.matte !== undefined && !["black", "white"].includes(policy.matte))
  )
    throw new Error("invalid_visual_policy");
  const frozen = structuredDigest("visual/v1/tolerance", policy);
  if (
    structuredDigest("visual/v1/surface", reference.surface) !==
    structuredDigest("visual/v1/surface", sample.surface)
  )
    return { outcome: "incompatible_profile" as const, policy: frozen };
  const { width, height } = reference.image;
  const total = width * height,
    profile = reference.surface.profile;
  const usable = (record: ReturnType<typeof fingerprint>) =>
    record.tagged.kind === record.surface.profile ||
    (record.tagged.kind === "untagged" && record.surface.profile === "srgb");
  const perceptualSupported =
    usable(reference) &&
    usable(sample) &&
    (reference.surface.alpha === "opaque" || policy.matte !== undefined);
  const background = policy.matte === "white" ? 1 : 0;
  const onMatte = ([r, g, b, a]: ReturnType<typeof color>) => {
    const rgb = toWorkingRgb([r, g, b], profile);
    const blend = (v: number) => v * a + background * (1 - a);
    return oklab([blend(rgb[0]), blend(rgb[1]), blend(rgb[2])] satisfies Triple);
  };
  let changed = 0,
    exactChanged = 0,
    maxDelta = 0,
    maxOklab = 0,
    sumA = 0,
    sumB = 0,
    squareA = 0,
    squareB = 0,
    products = 0;
  let bounds: Bounds | null = null;
  for (let i = 0; i < total; i++) {
    const at = i * 4,
      a = color(reference.image, at),
      b = color(sample.image, at),
      av = luma(a),
      bv = luma(b);
    sumA += av;
    sumB += bv;
    squareA += av * av;
    squareB += bv * bv;
    products += av * bv;
    const delta = Math.round(
      255 *
        Math.max(
          Math.abs(a[0] - b[0]),
          Math.abs(a[1] - b[1]),
          Math.abs(a[2] - b[2]),
          Math.abs(a[3] - b[3]),
        ),
    );
    if (delta > 0) {
      exactChanged++;
      const x = i % width,
        y = Math.floor(i / width);
      bounds =
        bounds === null
          ? { left: x, top: y, right: x + 1, bottom: y + 1 }
          : {
              left: Math.min(bounds.left, x),
              top: Math.min(bounds.top, y),
              right: Math.max(bounds.right, x + 1),
              bottom: Math.max(bounds.bottom, y + 1),
            };
    }
    if (delta > policy.channelDelta) changed++;
    maxDelta = Math.max(maxDelta, delta);
    if (perceptualSupported && delta > 0) {
      if (a[3] === 1 && b[3] === 1) maxOklab = Math.max(maxOklab, compareAppearance(a, b, profile));
      else {
        const one = onMatte(a),
          two = onMatte(b);
        maxOklab = Math.max(
          maxOklab,
          Math.hypot(one[0] - two[0], one[1] - two[1], one[2] - two[2]),
        );
      }
    }
  }
  const a = sumA / total,
    b = sumB / total,
    v1 = Math.max(0, squareA / total - a * a),
    v2 = Math.max(0, squareB / total - b * b),
    cov = products / total - a * b;
  const ssim =
    ((2 * a * b + 0.0001) * (2 * cov + 0.0009)) / ((a * a + b * b + 0.0001) * (v1 + v2 + 0.0009));
  const perceptual = perceptualSupported ? maxOklab : null;
  const pass =
    changed / total <= policy.changedShare &&
    ssim + 1e-12 >= policy.minSsim &&
    (perceptual === null || perceptual <= policy.maxOklab);
  return {
    outcome: pass ? ("within_policy" as const) : ("visual_regression" as const),
    policy: frozen,
    byteIdentity: reference.encoded === sample.encoded,
    pixelIdentity: reference.pixels === sample.pixels,
    exactChanged,
    changed,
    changedShare: changed / total,
    bounds,
    maxDelta,
    ssim: Math.min(1, ssim),
    oklab: perceptual,
    perceptualBasis: perceptual === null ? null : { profile, matte: policy.matte ?? null },
    metric: "global-alpha-weighted-ssim",
    frame: reference.surface.frame,
  };
}
export function reviewState(results: readonly Review[]) {
  if (
    results.length > 8 ||
    new Set(results.map(({ reviewer }) => reviewer)).size !== results.length ||
    results.some(
      (x) =>
        !x.independent ||
        !finite(x.seconds, 0.001, 7200) ||
        !["reference", "sample", "neither"].includes(x.preference),
    )
  )
    throw new Error("invalid_independent_review");
  return {
    status: results.some(({ veto }) => veto)
      ? "artist-veto"
      : results.length < 2
        ? "pending"
        : "reported",
    disagreement:
      results.length < 2 ? null : new Set(results.map(({ preference }) => preference)).size > 1,
    results: structuredClone(results),
  };
}
