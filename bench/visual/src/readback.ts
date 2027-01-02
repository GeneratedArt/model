import { sha256 } from "../../../packages/contracts/src/index.ts";

/** Compare technical linear RGBA8 bytes in top-left row order. */
export function compareLinearReadback(
  reference: Uint8Array,
  pixels: readonly number[],
  width: number,
  height: number,
  tolerance: number,
) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height > 1_048_576 ||
    !Number.isInteger(tolerance) ||
    tolerance < 0 ||
    tolerance > 255 ||
    reference.length !== width * height * 4 ||
    pixels.length !== reference.length
  )
    return { status: "refused" as const, reason: "rgba8_readback_shape" };
  const observed = new Uint8Array(reference.length);
  let maximumDelta = 0;
  let outside = 0;
  let first = null;
  let changedPixels = 0;
  let currentPixel = -1;
  for (const [at, expected] of reference.entries()) {
    const actual = pixels[at];
    if (actual === undefined || !Number.isInteger(actual) || actual < 0 || actual > 255)
      return { status: "refused" as const, reason: "rgba8_readback_value" };
    observed[at] = actual;
    const delta = Math.abs(expected - actual);
    maximumDelta = Math.max(maximumDelta, delta);
    if (delta <= tolerance) continue;
    outside++;
    const pixel = Math.floor(at / 4);
    if (pixel !== currentPixel) changedPixels++;
    currentPixel = pixel;
    first ??= { x: pixel % width, y: Math.floor(pixel / width), channel: at % 4, expected, actual };
  }
  return {
    status: "compared" as const,
    maximumDelta,
    outside,
    first,
    changedShare: changedPixels / (width * height),
    referenceDigest: sha256(reference),
    observedDigest: sha256(observed),
    transfer: "linear" as const,
    tolerance,
  };
}
