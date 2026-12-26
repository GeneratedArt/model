import type { Raster } from "@generatedart/bench-browser";
import { pixelAt } from "@generatedart/bench-browser";
import type { Rgb } from "./color.ts";
import type { Landmark } from "./expected.ts";

/** Center of the pixels that have a color, in pixels from the top left, or null. */
export function findMark(
  raster: Raster,
  color: Rgb,
  tolerance = 2,
): { x: number; y: number; pixels: number } | null {
  let x = 0;
  let y = 0;
  let pixels = 0;
  for (let i = 0; i < raster.width * raster.height; i++) {
    const near = color.every((v, c) => Math.abs((raster.rgba[i * 4 + c] ?? 0) - v) <= tolerance);
    if (!near) continue;
    x += (i % raster.width) + 0.5;
    y += Math.floor(i / raster.width) + 0.5;
    pixels++;
  }
  return pixels === 0 ? null : { x: x / pixels, y: y / pixels, pixels };
}

export interface LandmarkResult {
  name: string;
  /** Null when the mark is not in the picture at all. */
  distance: number | null;
}

export const compareLandmarks = (raster: Raster, expected: Landmark[]): LandmarkResult[] =>
  expected.map(({ name, color, x, y }) => {
    const seen = findMark(raster, color);
    return { name, distance: seen ? Math.hypot(seen.x - x, seen.y - y) : null };
  });

/** Largest channel difference at the middle of each of `colors.length` equal columns. */
export const compareSwatches = (raster: Raster, colors: { name: string; color: Rgb }[]) =>
  colors.map(({ name, color }, i) => {
    const x = Math.floor(((i + 0.5) * raster.width) / colors.length);
    const seen = pixelAt(raster, x, Math.floor(raster.height / 2));
    return {
      name,
      expected: [...color],
      seen: seen.slice(0, 3),
      delta: Math.max(...color.map((v, c) => Math.abs((seen[c] ?? 0) - v))),
    };
  });
