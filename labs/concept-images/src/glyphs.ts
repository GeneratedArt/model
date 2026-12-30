import type { Box } from "./composition.ts";

export type GlyphBox = Box;
const rows: Readonly<Record<string, string>> = {
  A: "0e111f1111",
  B: "1e111e111e",
  C: "0f1010100f",
  D: "1e1111111e",
  E: "1f101e101f",
  F: "1f101e1010",
  G: "0f1013110f",
  H: "11111f1111",
  I: "1f0404041f",
  J: "070202121c",
  K: "1112141a11",
  L: "101010101f",
  M: "111b151111",
  N: "1119151311",
  O: "0e1111110e",
  P: "1e111e1010",
  Q: "0e1111150b",
  R: "1e111e1413",
  S: "0f100e011e",
  T: "1f04040404",
  U: "111111110e",
  V: "1111110a04",
  W: "1111151b11",
  X: "110a040a11",
  Y: "110a040404",
  Z: "1f0204081f",
  "0": "0e1315110e",
  "1": "040c04040e",
  "2": "0e11020c1f",
  "3": "1e011e011e",
  "4": "060a121f02",
  "5": "1f101e011e",
  "6": "07101e110e",
  "7": "1f01020408",
  "8": "0e110e110e",
  "9": "0e110f011e",
  " ": "0000000000",
  "-": "00001f0000",
};

export function glyphs(text: string, [x, y, w, h]: Box, width: number, height: number): GlyphBox[] {
  if (!/^[A-Z0-9][A-Z0-9 -]{0,23}$/u.test(text)) throw new Error("unsupported_exact_copy");
  const size = Math.floor((h * height) / 5);
  if (size < 1 || (6 * text.length - 1) * size > w * width) throw new Error("copy_overflow");
  const marks: GlyphBox[] = [];
  for (const [i, character] of Array.from(text).entries()) {
    const glyph = rows[character];
    if (glyph === undefined) throw new Error("unsupported_exact_copy");
    for (let r = 0; r < 5; r++)
      for (let c = 0; c < 5; c++) {
        if ((Number.parseInt(glyph.slice(2 * r, 2 * r + 2), 16) & (16 >> c)) !== 0)
          marks.push([
            x + ((i * 6 + c) * size) / width,
            y + (r * size) / height,
            size / width,
            size / height,
          ]);
      }
  }
  return marks;
}
