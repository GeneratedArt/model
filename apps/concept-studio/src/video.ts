import { sha256 } from "../../../packages/contracts/src/index.ts";

const marker = Buffer.from("FRAME\n");
const HEADER = "YUV4MPEG2 W80 H80 F12:1 Ip A1:1 C444\n";
const header = Buffer.from(HEADER);
const pixels = 80 * 80;
const count = 72;
const size = pixels * 3;

/** Bounded, silent YUV4MPEG2. Explicit frame rate and frame bytes can be decoded offline. */
export function encodeLoop(rgba: readonly Uint8Array[]) {
  if (rgba.length !== count || rgba.some((frame) => frame.length !== pixels * 4))
    throw new Error("invalid-loop-frames");
  const frames = rgba.map((frame) => {
    const yuv = Buffer.alloc(size);
    for (let i = 0; i < pixels; i++) {
      const r = frame[i * 4] ?? 0,
        g = frame[i * 4 + 1] ?? 0,
        b = frame[i * 4 + 2] ?? 0;
      // Limited-range BT.601 luma and chroma.
      yuv[i] = Math.round(16 + (65.481 * r + 128.553 * g + 24.966 * b) / 255);
      yuv[pixels + i] = Math.round(128 + (-37.797 * r - 74.203 * g + 112 * b) / 255);
      yuv[2 * pixels + i] = Math.round(128 + (112 * r - 93.786 * g - 18.214 * b) / 255);
    }
    return Buffer.concat([marker, yuv]);
  });
  return Buffer.concat([header, ...frames]);
}

export function inspectLoop(data: Buffer) {
  const block = marker.length + size;
  if (
    data.length !== header.length + count * block ||
    data.subarray(0, header.length).toString() !== HEADER
  )
    return null;
  const digests = [];
  for (let offset = header.length; offset < data.length; offset += block) {
    if (!data.subarray(offset, offset + marker.length).equals(marker)) return null;
    const frame = data.subarray(offset + marker.length, offset + block);
    const luma = frame.subarray(0, pixels);
    if (!luma.some((value) => value !== luma[0])) return null;
    digests.push(sha256(frame));
  }
  if (new Set(digests).size < 2) return null;
  return { frames: digests.length, durationMs: 6000, fps: 12, digests };
}
