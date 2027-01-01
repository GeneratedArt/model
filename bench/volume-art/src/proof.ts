import { encodePng } from "../../browser/src/png.ts";
import { encodeSrgb } from "../../three/src/color.ts";
import { march, validateField, type Grid } from "./volume.ts";

const crossAxes = [
  [1, 2],
  [0, 2],
  [0, 1],
] as const;
type Controls = Parameters<typeof march>[2];

/** Orthographic section preview. Projection axis is spatial; the tick stays a field condition. */
export function rayPlate(
  grid: Grid,
  axis: 0 | 1 | 2,
  reverse: boolean,
  size: readonly [number, number],
  controls: Controls,
) {
  const [width, height] = size;
  if (
    ![0, 1, 2].includes(axis) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width * height > 16_384
  )
    throw new Error("volume_plate_budget");
  const { max } = validateField(grid.field);
  const pitch = max[axis] - grid.field.origin[axis];
  if (
    !Number.isFinite(controls.step) ||
    controls.step <= 0 ||
    Math.ceil(pitch / controls.step) * width * height > 2_000_000
  )
    throw new Error("volume_plate_work_budget");
  const [h, v] = crossAxes[axis];
  const rgba = new Uint8Array(width * height * 4);
  const direction: [number, number, number] = [0, 0, 0];
  direction[axis] = reverse ? -1 : 1;
  let visits = 0,
    incomplete = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const origin: [number, number, number] = [...grid.field.origin];
      origin[axis] = reverse ? max[axis] + 1 : origin[axis] - 1;
      origin[h] += ((x + 0.5) / width) * (max[h] - origin[h]);
      origin[v] += ((y + 0.5) / height) * (max[v] - origin[v]);
      const result = march(grid, { origin, direction }, controls);
      const pixel = (y * width + x) * 4;
      visits += result.visits;
      if (result.status === "incomplete") {
        incomplete++;
        rgba.set([230, 37, 110, 255], pixel);
      } else {
        for (const [channel, background] of [0.006, 0.012, 0.031].entries()) {
          const linear = (result.color[channel] ?? 0) + (1 - result.alpha) * background;
          rgba[pixel + channel] = Math.round(encodeSrgb(Math.min(1, linear)) * 255);
        }
        rgba[pixel + 3] = 255;
      }
    }
  }
  return { png: encodePng({ width, height, rgba }), visits, incomplete, size };
}
