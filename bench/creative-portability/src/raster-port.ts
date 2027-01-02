import type { Mark } from "../../../packages/visual-program/src/kernel.mjs";

type Raster = { readonly width: number; readonly height: number; readonly rgba: Uint8Array };
/** Compare colour off anti-aliased boundaries and require coverage at CPU-painted pixels. */
export function compareBrowserRaster(
  reference: Raster,
  observed: Uint8Array,
  background: string,
  marks: readonly Mark[],
) {
  const { width, height, rgba } = reference;
  if (observed.length !== rgba.length || rgba.length !== width * height * 4)
    throw new Error("raster_size_mismatch");
  const edge = new Uint8Array(width * height);
  for (const { x, y, radius } of marks) {
    for (
      let row = Math.max(0, Math.floor(y - radius - 1));
      row < Math.min(height, Math.ceil(y + radius + 1));
      row++
    )
      for (
        let col = Math.max(0, Math.floor(x - radius - 1));
        col < Math.min(width, Math.ceil(x + radius + 1));
        col++
      )
        if (Math.abs(Math.hypot(col + 0.5 - x, row + 0.5 - y) - radius) < 1)
          edge[row * width + col] = 1;
  }
  const colour = Number.parseInt(background.slice(1), 16);
  const ground = [colour >>> 16, (colour >>> 8) & 255, colour & 255];
  const painted = (pixels: Uint8Array, offset: number) =>
    ground.some((channel, i) => Math.abs(channel - (pixels[offset + i] ?? NaN)) >= 8);
  let checked = 0,
    foreground = 0,
    retained = 0,
    maxDifference = 0;
  for (let i = 0; i < edge.length; i++) {
    const offset = i * 4;
    if (painted(rgba, offset)) {
      foreground++;
      if (painted(observed, offset)) retained++;
    }
    if (edge[i]) continue;
    checked++;
    for (let channel = 0; channel < 4; channel++)
      maxDifference = Math.max(
        maxDifference,
        Math.abs((rgba[offset + channel] ?? NaN) - (observed[offset + channel] ?? NaN)),
      );
  }
  return {
    checked,
    foreground,
    retained,
    maxDifference,
    matched: checked > 0 && foreground > 0 && retained / foreground >= 0.8 && maxDifference <= 4,
  };
}
