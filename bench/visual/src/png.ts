import { crc32, deflateSync, inflateSync } from "node:zlib";
import { sha256 } from "@generatedart/contracts";

export type PngErrorCode = "not_png" | "damaged" | "unsupported" | "too_large";

export class PngError extends Error {
  override readonly name = "PngError";
  readonly code: PngErrorCode;
  constructor(code: PngErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export interface Raster {
  width: number;
  height: number;
  /** Straight-alpha RGBA, 8 bits per channel. */
  data: Uint8Array;
}

export interface DecodedPng extends Raster {
  encodedDigest: string;
  /** Digest of size and visible pixels. Colour under full transparency is not visible. */
  pixelDigest: string;
  bitDepth: number;
  colorType: number;
  /** `untagged` is commonly shown as sRGB, but the file does not say so. */
  profile: "untagged" | "srgb" | `custom ${string}` | `icc ${string}` | `cicp ${string}`;
  hasTransparency: boolean;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
export const MAX_PIXELS = 4096 * 4096;

const COLOR_LENGTH: Record<string, number> = { cICP: 4, sRGB: 1, gAMA: 4, cHRM: 32 };
/** The values that encoders write beside sRGB. */
const SRGB_GAMMA = 45455;
const SRGB_PRIMARIES = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000];

/** The one description a viewer uses, in the order that the PNG specification gives. */
function profileOf(tags: Map<string, Buffer>): DecodedPng["profile"] {
  const cicp = tags.get("cICP")?.toString("hex");
  if (cicp !== undefined) return cicp === "010d0001" ? "srgb" : `cicp ${cicp}`;
  const icc = tags.get("iCCP");
  if (icc !== undefined) return `icc ${sha256(icc)}`;
  if (tags.has("sRGB")) return "srgb";
  const gamma = tags.get("gAMA")?.readUInt32BE(0) ?? SRGB_GAMMA;
  const chroma = tags.get("cHRM");
  const primaries = SRGB_PRIMARIES.map((v, i) => chroma?.readUInt32BE(i * 4) ?? v);
  return gamma === SRGB_GAMMA && primaries.every((v, i) => v === SRGB_PRIMARIES[i])
    ? "untagged"
    : `custom ${[gamma, ...primaries].join(" ")}`;
}

export function pixelDigest({ width, height, data }: Raster): string {
  const visible = Buffer.from(data);
  for (let i = 0; i < visible.length; i += 4) {
    if (visible[i + 3] === 0) visible.fill(0, i, i + 3);
  }
  return sha256(Buffer.concat([Buffer.from(`rgba8 ${width}x${height}\n`), visible]));
}

/** Strict decoder for 8-bit, non-interlaced PNG. Anything else is refused and not guessed at. */
export function decodePng(bytes: Uint8Array): DecodedPng {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new PngError("not_png", "no PNG signature");
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const tags = new Map<string, Buffer>();
  const parts: Buffer[] = [];
  let previous = "";
  let ended = false;
  let offset = 8;
  while (!ended) {
    if (offset + 12 > file.length) throw new PngError("damaged", "file is truncated");
    const length = file.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > file.length) throw new PngError("damaged", "chunk is truncated");
    const type = file.toString("latin1", offset + 4, offset + 8);
    const body = file.subarray(offset + 8, end - 4);
    if (crc32(file.subarray(offset + 4, end - 4)) !== file.readUInt32BE(end - 4)) {
      throw new PngError("damaged", "chunk checksum does not match");
    }
    if (colorType === -1 && type !== "IHDR") throw new PngError("damaged", "header is not first");
    switch (type) {
      case "IHDR":
        if (colorType !== -1 || length !== 13) throw new PngError("damaged", "bad header");
        width = body.readUInt32BE(0);
        height = body.readUInt32BE(4);
        bitDepth = body.readUInt8(8);
        colorType = body.readUInt8(9);
        if (width === 0 || height === 0) throw new PngError("damaged", "image is empty");
        if (width * height > MAX_PIXELS) throw new PngError("too_large", "too many pixels");
        if (body.readUInt8(10) !== 0 || body.readUInt8(11) !== 0) {
          throw new PngError("damaged", "unknown compression or filter method");
        }
        if (bitDepth !== 8 || !(colorType in CHANNELS) || body.readUInt8(12) !== 0) {
          throw new PngError("unsupported", "only 8-bit, non-interlaced images");
        }
        break;
      case "PLTE":
        if (palette !== undefined || transparency !== undefined || parts.length > 0) {
          throw new PngError("damaged", "palette is repeated or misplaced");
        }
        if (colorType === 0 || colorType === 4 || length % 3 !== 0 || length < 3 || length > 768) {
          throw new PngError("damaged", "bad palette");
        }
        palette = body;
        break;
      case "tRNS": {
        if (transparency !== undefined || parts.length > 0) {
          throw new PngError("damaged", "transparency is repeated or misplaced");
        }
        const entries = (palette?.length ?? 0) / 3;
        const fits =
          colorType === 3
            ? length >= 1 && length <= entries
            : length === { 0: 2, 2: 6 }[colorType as 0 | 2];
        if (!fits) throw new PngError("damaged", "bad transparency");
        transparency = body;
        break;
      }
      case "cICP":
      case "iCCP":
      case "sRGB":
      case "gAMA":
      case "cHRM":
        if (tags.has(type)) throw new PngError("damaged", "colour chunk is repeated");
        // Viewers may ignore a late one, so the file would not mean one thing.
        if (palette !== undefined || parts.length > 0) {
          throw new PngError("damaged", "colour chunk is misplaced");
        }
        if (length !== (COLOR_LENGTH[type] ?? length)) {
          throw new PngError("damaged", "colour chunk has the wrong size");
        }
        tags.set(type, body);
        break;
      case "acTL":
        throw new PngError("unsupported", "animated PNG");
      case "IDAT":
        if (parts.length > 0 && previous !== "IDAT") {
          throw new PngError("damaged", "image data is interrupted");
        }
        parts.push(body);
        break;
      case "IEND":
        if (length !== 0) throw new PngError("damaged", "bad end of image");
        ended = true;
        break;
      default:
        // An uppercase first letter marks a chunk that must be understood.
        if (/^[A-Z]/.test(type)) throw new PngError("unsupported", "unknown critical chunk");
    }
    previous = type;
    offset = end;
  }
  if (offset !== file.length) throw new PngError("damaged", "data after the end of the image");

  const channels = CHANNELS[colorType] ?? 0;
  const stride = width * channels;
  let raw: Buffer;
  let used: boolean;
  try {
    const packed = Buffer.concat(parts);
    // The types do not describe the result that `info` gives.
    const out = inflateSync(packed, {
      maxOutputLength: (stride + 1) * height + 1,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    raw = out.buffer;
    used = out.engine.bytesWritten === packed.length;
  } catch {
    throw new PngError("damaged", "image data does not inflate");
  }
  if (!used) throw new PngError("damaged", "data after the end of the image data");
  if (raw.length !== (stride + 1) * height) throw new PngError("damaged", "wrong amount of data");
  const pixels = unfilter(raw, stride, height, channels);
  const data = expand(pixels, width * height, colorType, palette, transparency);
  let hasTransparency = false;
  for (let i = 3; i < data.length && !hasTransparency; i += 4) hasTransparency = data[i] !== 255;
  const raster = { width, height, data };
  return {
    ...raster,
    encodedDigest: sha256(bytes),
    pixelDigest: pixelDigest(raster),
    bitDepth,
    colorType,
    profile: profileOf(tags),
    hasTransparency,
  };
}

function unfilter(raw: Buffer, stride: number, height: number, bpp: number): Uint8Array {
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    if (filter > 4) throw new PngError("damaged", "unknown row filter");
    const from = y * (stride + 1) + 1;
    const to = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? (out[to + x - bpp] ?? 0) : 0;
      const up = y > 0 ? (out[to + x - stride] ?? 0) : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const corner = x >= bpp && y > 0 ? (out[to + x - stride - bpp] ?? 0) : 0;
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      out[to + x] = (raw[from + x] ?? 0) + predicted;
    }
  }
  return out;
}

function expand(
  pixels: Uint8Array,
  count: number,
  colorType: number,
  palette: Buffer | undefined,
  transparency: Buffer | undefined,
): Uint8Array {
  if (colorType === 6) return pixels;
  const data = new Uint8Array(count * 4);
  if (colorType === 3 && palette === undefined) throw new PngError("damaged", "palette is missing");
  const key =
    transparency === undefined || colorType === 3
      ? null
      : Array.from({ length: transparency.length / 2 }, (_, i) => transparency.readUInt16BE(i * 2));
  for (let i = 0; i < count; i++) {
    let r: number;
    let g: number;
    let b: number;
    let a = 255;
    if (colorType === 3) {
      const index = pixels[i] ?? 0;
      if (palette === undefined || index * 3 + 2 >= palette.length) {
        throw new PngError("damaged", "pixel is outside the palette");
      }
      [r = 0, g = 0, b = 0] = palette.subarray(index * 3, index * 3 + 3);
      a = transparency?.[index] ?? 255;
    } else if (colorType === 2) {
      [r = 0, g = 0, b = 0] = pixels.subarray(i * 3, i * 3 + 3);
      if (key?.[0] === r && key[1] === g && key[2] === b) a = 0;
    } else {
      const step = colorType === 4 ? 2 : 1;
      r = g = b = pixels[i * step] ?? 0;
      if (colorType === 4) a = pixels[i * 2 + 1] ?? 0;
      else if (key?.[0] === r) a = 0;
    }
    data.set([r, g, b, a], i * 4);
  }
  return data;
}

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
  return out;
}

/** Encodes RGBA. `level` and `filter` change the bytes and never the pixels. */
export function encodePng(
  { width, height, data }: Raster,
  options: { level?: number; filter?: 0 | 1; chunks?: [type: string, body: Uint8Array][] } = {},
): Uint8Array {
  const filter = options.filter ?? 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = filter;
    for (let x = 0; x < stride; x++) {
      const left = filter === 1 && x >= 4 ? (data[y * stride + x - 4] ?? 0) : 0;
      raw[at + 1 + x] = (data[y * stride + x] ?? 0) - left;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    ...(options.chunks ?? []).map(([type, body]) => chunk(type, body)),
    chunk("IDAT", deflateSync(raw, { level: options.level ?? 6 })),
    chunk("IEND", new Uint8Array()),
  ]);
}
