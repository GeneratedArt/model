import { evaluate, type Mark, type Pointer } from "./kernel.mjs";
import { inspectProgram, type VisualProgram } from "./program.ts";

export function frameGeometry(input: VisualProgram, frame: number, pointer?: Pointer) {
  const { program } = inspectProgram(input);
  const layers = evaluate(program, frame, pointer);
  return { layers, marks: layers.get(program.output) ?? [] };
}

const channels = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

/** Deterministic opaque RGBA8 circle raster. This is a trusted CPU reference, not a browser. */
export function rasterReference(input: VisualProgram, frame: number, pointer?: Pointer) {
  const { program } = inspectProgram(input);
  const { marks } = frameGeometry(program, frame, pointer);
  const { width, height } = program;
  const rgba = new Uint8Array(width * height * 4);
  const bg = channels(program.background);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba.set(bg, offset);
    rgba[offset + 3] = 255;
  }
  const colours = program.palette.map(channels);
  let work = 0;
  for (const point of marks) {
    const { x, y, radius, alpha } = point;
    const left = Math.max(0, Math.floor(x - radius));
    const right = Math.min(width, Math.ceil(x + radius));
    const top = Math.max(0, Math.floor(y - radius));
    const bottom = Math.min(height, Math.ceil(y + radius));
    if (left >= right || top >= bottom) continue;
    work += (right - left) * (bottom - top);
    if (work > 16_000_000) throw new Error("cpu_raster_budget_exceeded");
    const ink = colours[point.ink];
    if (!ink) throw new Error("invalid_reference_palette");
    for (let row = top; row < bottom; row++)
      for (let col = left; col < right; col++) {
        if ((col + 0.5 - x) ** 2 + (row + 0.5 - y) ** 2 > radius ** 2) continue;
        const offset = (row * width + col) * 4;
        for (let channel = 0; channel < 3; channel++) {
          rgba[offset + channel] = Math.round(
            (ink[channel] ?? 0) * alpha + (rgba[offset + channel] ?? 0) * (1 - alpha),
          );
        }
      }
  }
  return { width, height, rgba, marks };
}

export function changedBounds(
  before: Uint8Array,
  after: Uint8Array,
  width: number,
  height: number,
) {
  if (before.length !== width * height * 4 || after.length !== before.length)
    throw new Error("raster_shape_mismatch");
  let left = width,
    top = height,
    right = 0,
    bottom = 0,
    pixels = 0;
  for (let pixel = 0; pixel < width * height; pixel++) {
    const offset = pixel * 4;
    if ([0, 1, 2, 3].every((channel) => before[offset + channel] === after[offset + channel]))
      continue;
    const x = pixel % width,
      y = Math.floor(pixel / width);
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(x + 1, right);
    bottom = Math.max(y + 1, bottom);
    pixels++;
  }
  return pixels === 0 ? null : { left, top, right, bottom, pixels };
}

export function finiteGeometry(marks: readonly Mark[]): boolean {
  return marks.every((point) => Object.values(point).every(Number.isFinite));
}
