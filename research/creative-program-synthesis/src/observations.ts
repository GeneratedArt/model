import { rasterDigest } from "../../../packages/artwork-manifest/src/digests.ts";
import {
  inspectProgram,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";

const rgb = (colour: string) => {
  const value = Number.parseInt(colour.slice(1), 16);
  return [value >>> 16, (value >>> 8) & 255, value & 255];
};

/** Public CPU-frame observations. No generator score or assertion enters this measurement. */
export function observeComposition(program: VisualProgram) {
  const { estimate } = inspectProgram(program);
  const times = [...new Set([0, Math.floor(program.frames / 3), program.frames - 1])];
  const background = rgb(program.background);
  const focus = rgb(program.palette.at(-1) ?? program.background);
  const frames = times.map((frame) => {
    const { width, height, rgba } = rasterReference(program, frame);
    let visible = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (background.some((channel, index) => channel !== rgba[i + index])) visible++;
    }
    const centre = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
    return {
      frame,
      visible,
      rgbaDigest: rasterDigest(width, height, rgba),
      focusVisible: focus.every((channel, index) => channel === rgba[centre + index]),
    };
  });
  const frameDigests = new Set(frames.map(({ rgbaDigest }) => rgbaDigest));
  return { frames, moving: frameDigests.size > 1, work: estimate.work };
}
