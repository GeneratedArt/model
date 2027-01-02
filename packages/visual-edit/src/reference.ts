import { rasterDigest } from "../../artwork-manifest/src/digests.ts";
import {
  inspectProgram,
  programDigest,
  type VisualProgram,
} from "../../visual-program/src/program.ts";
import { rasterReference } from "../../visual-program/src/reference.ts";
import { refineSpace, type EditRequest } from "./refine.ts";

export interface VisualReference {
  readonly purpose: "local_composition_feedback";
  readonly rightsDigest: string;
  readonly rasterDigest: string;
  readonly rgba: Uint8Array;
}

/** Reference feedback transfers only a measurable background-coverage target for one marked region. */
export function refineFromReference(
  input: VisualProgram,
  request: Omit<EditRequest, "minimumGainPixels">,
  reference: VisualReference,
  authorize: (rightsDigest: string, rasterDigest: string) => boolean,
  limits?: Parameters<typeof refineSpace>[2],
) {
  const { rightsDigest, rasterDigest: expectedRaster, purpose } = reference;
  const { program } = inspectProgram(input);
  if (request.base !== programDigest(program)) throw new Error("stale_edit");
  limits?.signal?.throwIfAborted();
  const { width, height } = program;
  const { left, right, top, bottom } = request.region;
  if (
    (purpose as unknown) !== "local_composition_feedback" ||
    !/^sha256:[a-f0-9]{64}$/u.test(rightsDigest) ||
    reference.rgba.byteLength !== width * height * 4 ||
    ![left, right, top, bottom].every(Number.isSafeInteger) ||
    left < 0 ||
    left >= right ||
    right > width ||
    top < 0 ||
    top >= bottom ||
    bottom > height
  )
    throw new Error("invalid_visual_reference");
  if ((authorize(rightsDigest, expectedRaster) as unknown) !== true)
    throw new Error("reference_rights_denied");
  const rgba = Uint8Array.from(reference.rgba);
  if (rasterDigest(width, height, rgba) !== expectedRaster)
    throw new Error("reference_digest_mismatch");
  const baseline = rasterReference(program, request.frame).rgba;
  const numeric = Number.parseInt(program.background.slice(1), 16);
  const background = [numeric >>> 16, (numeric >>> 8) & 255, numeric & 255, 255];
  let referencePixels = 0;
  let baselinePixels = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const offset = (y * width + x) * 4;
      if (background.every((part, channel) => baseline[offset + channel] === part))
        baselinePixels++;
      if (background.every((part, channel) => rgba[offset + channel] === part)) referencePixels++;
    }
  }
  const minimumGainPixels = referencePixels - baselinePixels;
  if (minimumGainPixels < 1)
    return { status: "target_already_met" as const, baselinePixels, referencePixels };
  const feedback = refineSpace(program, { ...request, minimumGainPixels }, limits);
  limits?.signal?.throwIfAborted();
  if ((authorize(rightsDigest, expectedRaster) as unknown) !== true)
    throw new Error("reference_rights_ended");
  return {
    status: "proposed" as const,
    referenceDigest: expectedRaster,
    baselinePixels,
    referencePixels,
    feedback,
  };
}
