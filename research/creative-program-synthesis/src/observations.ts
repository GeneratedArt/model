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

export const captureTimes = ({ frames }: VisualProgram) => [
  ...new Set([0, Math.floor(frames / 3), frames - 1]),
];

export function pixelMetrics(program: VisualProgram, rgba: Uint8Array, tolerance = 0) {
  const { width, height } = program;
  const background = rgb(program.background);
  const focus = rgb(program.palette.at(-1) ?? program.background);
  const fixed = program.nodes.find(({ op }) => op === "centre");
  const radius = fixed && typeof fixed.args[0] === "number" ? fixed.args[0] + 1 : 0;
  let visible = 0;
  let outerVisible = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (
      !background.some((channel, index) => Math.abs(channel - (rgba[i + index] ?? 0)) > tolerance)
    )
      continue;
    visible++;
    const cell = i / 4;
    if (
      Math.hypot((cell % width) + 0.5 - width / 2, Math.floor(cell / width) + 0.5 - height / 2) >
      radius
    )
      outerVisible++;
  }
  const centre = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
  return {
    visible,
    outerVisible,
    focusVisible: focus.every(
      (channel, index) => Math.abs(channel - (rgba[centre + index] ?? 0)) <= tolerance,
    ),
  };
}

/** Public CPU-frame observations. No generator score or assertion enters this measurement. */
export function observeComposition(program: VisualProgram) {
  const { estimate } = inspectProgram(program);
  const frames = captureTimes(program).map((frame) => {
    const { width, height, rgba } = rasterReference(program, frame);
    return { frame, rgbaDigest: rasterDigest(width, height, rgba), ...pixelMetrics(program, rgba) };
  });
  const frameDigests = new Set(frames.map(({ rgbaDigest }) => rgbaDigest));
  return { frames, moving: frameDigests.size > 1, work: estimate.work };
}
