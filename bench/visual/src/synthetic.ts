import type { Raster } from "./png.ts";

/** Deterministic synthetic art and known defects. Nothing here comes from an artist. */
export function syntheticImage(seed = 1, width = 128, height = 128): Raster {
  const data = new Uint8Array(width * height * 4);
  const phase = (seed * 0.754877666) % 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [u, v] = [x / width, y / height];
      const ring = Math.sin(40 * Math.hypot(u - 0.3 - phase * 0.3, v - 0.55));
      const i = (y * width + x) * 4;
      data[i] = Math.round(40 + 150 * u + 40 * ring);
      data[i + 1] = Math.round(60 + 120 * v - 30 * ring);
      data[i + 2] = Math.round(110 + 70 * (1 - u) + 20 * Math.sin(9 * (u + v + phase)));
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

function edit(image: Raster, change: (data: Uint8Array, i: number, x: number, y: number) => void) {
  const data = Uint8Array.from(image.data);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) change(data, (y * image.width + x) * 4, x, y);
  }
  return { ...image, data };
}

export const DEFECTS: Record<string, (image: Raster) => Raster> = {
  "small-hole": (image) =>
    edit(image, (d, i, x, y) => {
      if (x >= 61 && x < 66 && y >= 40 && y < 45) d.fill(0, i, i + 3);
    }),
  "missing-asset": (image) =>
    edit(image, (d, i, x, y) => {
      if (x > 80 && y > 80) d.fill(255, i, i + 3);
    }),
  "color-cast": (image) =>
    edit(image, (d, i) => {
      d[i] = Math.min(255, (d[i] ?? 0) + 9);
    }),
  "wrong-transfer": (image) =>
    edit(image, (d, i) => {
      for (let c = 0; c < 3; c++) d[i + c] = Math.round(255 * ((d[i + c] ?? 0) / 255) ** 1.18);
    }),
  "one-pixel-shift": (image) =>
    edit(image, (d, i, x, y) => {
      const from = (y * image.width + Math.max(0, x - 1)) * 4;
      d.set(image.data.subarray(from, from + 4), i);
    }),
  "lost-alpha": (image) =>
    edit(image, (d, i, x) => {
      if (x < 20) d[i + 3] = 200;
    }),
  "swapped-channels": (image) =>
    edit(image, (d, i) => {
      [d[i], d[i + 2]] = [d[i + 2] ?? 0, d[i] ?? 0];
    }),
  "all-black": (image) =>
    edit(image, (d, i) => {
      d.fill(0, i, i + 3);
    }),
};

/** Differences a viewer cannot see, such as a rasterizer rounding the other way. */
export function rasterNoise(image: Raster, seed: number): Raster {
  let state = seed >>> 0 || 1;
  return edit(image, (d, i) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9;
    const c = (state >>> 8) % 3;
    if (state >>> 24 < 40)
      d[i + c] = Math.max(0, Math.min(255, (d[i + c] ?? 0) + ((state & 1) * 2 - 1)));
  });
}
