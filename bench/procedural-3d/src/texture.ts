import { decodePng, encodePng } from "../../browser/src/png.ts";
import { encodeSrgb } from "../../three/src/color.ts";
import type { Vec3 } from "./vector.ts";

export interface BaseTexture {
  readonly png: Uint8Array;
  readonly colorSpace: "srgb";
}

const MAX_EDGE = 128;
export function inspectBaseTexture(texture: BaseTexture) {
  if (
    (texture.colorSpace as unknown) !== "srgb" ||
    !(texture.png instanceof Uint8Array) ||
    texture.png.length < 45 ||
    texture.png.length > 4 * MAX_EDGE * MAX_EDGE + 2048
  )
    throw new Error("texture_transfer_or_budget");
  const header = new DataView(texture.png.buffer, texture.png.byteOffset, texture.png.byteLength);
  if (header.getUint32(16) > MAX_EDGE || header.getUint32(20) > MAX_EDGE)
    throw new Error("texture_dimensions");
  try {
    const decoded = decodePng(texture.png);
    // Canonical output validates framing and CRC and excludes conflicting embedded colour profiles.
    if (
      !Buffer.from(encodePng(decoded)).equals(texture.png) ||
      decoded.rgba.some((value, i) => i % 4 === 3 && value !== 255)
    )
      throw new Error("unsupported_texture_pixels");
    return decoded;
  } catch {
    throw new Error("unsupported_texture_pixels");
  }
}

export function wovenTexture(controls: {
  readonly size: number;
  readonly repeats: number;
  readonly ground: Vec3;
  readonly thread: Vec3;
}): BaseTexture {
  const { size, repeats, ground, thread } = controls;
  if (
    !Number.isSafeInteger(size) ||
    size < 8 ||
    size > MAX_EDGE ||
    !Number.isSafeInteger(repeats) ||
    repeats < 1 ||
    repeats * 4 > size ||
    ![...ground, ...thread].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
  )
    throw new Error("texture_pattern_controls");
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) * repeats * 2 * Math.PI) / size;
      const v = ((y + 0.5) * repeats * 2 * Math.PI) / size;
      const blend = 0.48 + 0.2 * (Math.cos(u) + Math.cos(v)) + 0.1 * Math.cos(u + v);
      for (const axis of [0, 1, 2] as const) {
        rgba[4 * (y * size + x) + axis] = Math.round(
          255 * encodeSrgb(ground[axis] * (1 - blend) + thread[axis] * blend),
        );
      }
      rgba[4 * (y * size + x) + 3] = 255;
    }
  return { png: encodePng({ width: size, height: size, rgba }), colorSpace: "srgb" };
}
