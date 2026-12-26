/**
 * Builds a tiny TrueType font from rectangles, so font tests need no third-party font.
 * Every glyph is one box with exact, known edges, which makes text measurable in pixels.
 */
export const UNITS_PER_EM = 1000;

export interface BoxGlyph {
  character: string;
  advance: number;
  /** Edges in font units, y up from the baseline. */
  box: [left: number, bottom: number, right: number, top: number];
}

class Writer {
  readonly bytes: number[] = [];
  u8(...values: number[]): this {
    for (const v of values) this.bytes.push(v & 255);
    return this;
  }
  u16(...values: number[]): this {
    for (const v of values) this.u8(v >> 8, v);
    return this;
  }
  u32(...values: number[]): this {
    for (const v of values) this.u16(v >>> 16, v);
    return this;
  }
}

export function buildBoxFont(family: string, glyphs: BoxGlyph[]): Uint8Array {
  const chars = [...glyphs].sort((a, b) => a.character.charCodeAt(0) - b.character.charCodeAt(0));
  const ascent = 800;
  const descent = -200;
  const outlines = chars.map(
    ({ box: [l, b, r, t] }) =>
      // One contour of four on-curve points, clockwise as TrueType expects.
      new Writer()
        .u16(1, l, b, r, t)
        .u16(3)
        .u16(0)
        .u8(1, 1, 1, 1)
        .u16(l, 0, r - l, 0)
        .u16(b, t - b, 0, b - t)
        .u8(0, 0).bytes,
  );
  const glyf: number[] = [];
  const loca = new Writer().u32(0, 0); // Glyph 0 (.notdef) is empty.
  for (const outline of outlines) {
    glyf.push(...outline);
    while (glyf.length % 4) glyf.push(0);
    loca.u32(glyf.length);
  }
  const count = chars.length + 1;
  const codes = chars.map((g) => g.character.charCodeAt(0));
  const segments = codes.length + 1;
  const power = Math.floor(Math.log2(segments));
  const search = 2 * 2 ** power;
  const cmap = new Writer()
    .u16(0, 1, 3, 1)
    .u32(12)
    .u16(4, 16 + 8 * segments, 0, segments * 2, search, power, segments * 2 - search)
    .u16(...codes, 0xffff)
    .u16(0)
    .u16(...codes, 0xffff)
    .u16(...codes.map((c, i) => i + 1 - c), 1)
    .u16(...new Array<number>(segments).fill(0));
  const hmtx = new Writer().u16(500, 0);
  for (const g of chars) hmtx.u16(g.advance, g.box[0]);
  const names = (
    [
      [1, family],
      [2, "Regular"],
      [3, `${family} synthetic`],
      [4, family],
      [5, "Version 1.0"],
      [6, family.replaceAll(" ", "")],
    ] as const
  ).map(([id, text]) => [id, [...Buffer.from(text, "utf16le").swap16()]] as const);
  const name = new Writer().u16(0, names.length, 6 + 12 * names.length);
  let offset = 0;
  for (const [id, text] of names) {
    name.u16(3, 1, 0x409, id, text.length, offset);
    offset += text.length;
  }
  for (const [, text] of names) name.u8(...text);
  const right = Math.max(...chars.map((g) => g.box[2]));
  const top = Math.max(...chars.map((g) => g.box[3]));
  const maxAdvance = Math.max(500, ...chars.map((g) => g.advance));
  const tables: Record<string, number[]> = {
    "OS/2": new Writer()
      .u16(4, 500, 400, 5, 0, 650, 700, 0, 140, 650, 700, 0, 480, 50, 250, 0)
      .u8(...new Array<number>(10).fill(0))
      .u32(1, 0, 0, 0)
      .u8(0x53, 0x59, 0x4e, 0x54)
      .u16(0x40, codes[0] ?? 0, codes.at(-1) ?? 0, ascent, descent, 0, ascent, -descent)
      .u32(1, 0)
      .u16(500, 700, 0, 32, 1).bytes,
    cmap: cmap.bytes,
    glyf,
    head: new Writer()
      .u32(0x10000, 0x10000, 0, 0x5f0f3cf5)
      .u16(0, UNITS_PER_EM)
      .u32(0, 0, 0, 0)
      .u16(0, 0, right, top, 0, 8, 2, 1, 0).bytes,
    hhea: new Writer()
      .u32(0x10000)
      .u16(ascent, descent, 0, maxAdvance, 0, 0, right, 1, 0, 0, 0, 0, 0, 0, 0, count).bytes,
    hmtx: hmtx.bytes,
    loca: loca.bytes,
    maxp: new Writer().u32(0x10000).u16(count, 4, 1, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0).bytes,
    name: name.bytes,
    post: new Writer().u32(0x30000, 0).u16(0, 50).u32(0, 0, 0, 0, 0).bytes,
  };
  const tags = Object.keys(tables).sort();
  const checksum = (bytes: number[]) => {
    let sum = 0;
    for (let i = 0; i < bytes.length; i += 4) {
      sum =
        (sum +
          (((bytes[i] ?? 0) << 24) |
            ((bytes[i + 1] ?? 0) << 16) |
            ((bytes[i + 2] ?? 0) << 8) |
            (bytes[i + 3] ?? 0))) >>>
        0;
    }
    return sum;
  };
  const log = Math.floor(Math.log2(tags.length));
  const header = new Writer()
    .u32(0x10000)
    .u16(tags.length, 16 * 2 ** log, log, 16 * (tags.length - 2 ** log));
  const body: number[] = [];
  let headAt = 0;
  for (const tag of tags) {
    const table = tables[tag] ?? [];
    const start = 12 + 16 * tags.length + body.length;
    if (tag === "head") headAt = start;
    header.u8(...Buffer.from(tag, "latin1")).u32(checksum(table), start, table.length);
    body.push(...table);
    while (body.length % 4) body.push(0);
  }
  const font = [...header.bytes, ...body];
  const adjust = new Writer().u32((0xb1b0afba - checksum(font)) >>> 0).bytes;
  font.splice(headAt + 8, 4, ...adjust);
  return Uint8Array.from(font);
}
