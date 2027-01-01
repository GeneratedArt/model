import { crc32, inflateSync } from "node:zlib";
import { sha256 } from "../../../packages/contracts/src/index.ts";

export type PngProfile =
  | { kind: "untagged" }
  | { kind: "srgb" | "display-p3" }
  | { kind: "icc"; digest: string }
  | { kind: "unresolved-chromaticity" };

/** Read the bounded colour signalling before comparisons use a declared profile. */
export function pngProfile(bytes: Uint8Array): PngProfile {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let profile: PngProfile = { kind: "untagged" };
  let ended = false;
  let imageData = false;
  let fallbackChromaticity = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = view.getUint32(at);
    const start = at + 8;
    const end = start + length;
    if (end + 4 > bytes.length) throw new Error("truncated_visual_png");
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    at = end + 4;
    if (type === "IEND") {
      if (length !== 0 || at !== bytes.length) throw new Error("invalid_visual_png_end");
      ended = true;
      break;
    }
    if (type === "IDAT") imageData = true;
    if (type === "cHRM" || type === "gAMA") fallbackChromaticity = true;
    if (type !== "sRGB" && type !== "iCCP" && type !== "cICP") continue;
    if (
      imageData ||
      profile.kind !== "untagged" ||
      crc32(bytes.subarray(start - 4, end)) !== view.getUint32(end)
    )
      throw new Error("invalid_visual_png_profile");
    const body = bytes.subarray(start, end);
    if (type === "sRGB") {
      if (length !== 1 || (body[0] ?? 4) > 3) throw new Error("invalid_visual_png_profile");
      profile = { kind: "srgb" };
    } else if (type === "cICP") {
      const [primaries, transfer, matrix, full] = body;
      if (
        length !== 4 ||
        transfer !== 13 ||
        matrix !== 0 ||
        full !== 1 ||
        (primaries !== 1 && primaries !== 12)
      )
        throw new Error("unsupported_visual_png_profile");
      profile = { kind: primaries === 1 ? "srgb" : "display-p3" };
    } else {
      const sep = body.indexOf(0);
      if (sep < 1 || sep > 79 || body[sep + 1] !== 0) throw new Error("invalid_visual_png_profile");
      const icc = inflateSync(body.subarray(sep + 2), { maxOutputLength: 1024 * 1024 });
      if (
        icc.length < 132 ||
        icc.readUInt32BE(0) !== icc.length ||
        icc.toString("ascii", 16, 20) !== "RGB " ||
        icc.toString("ascii", 36, 40) !== "acsp"
      )
        throw new Error("invalid_visual_icc_profile");
      profile = { kind: "icc", digest: sha256(icc) };
    }
  }
  if (!ended || !imageData) throw new Error("truncated_visual_png");
  return profile.kind === "untagged" && fallbackChromaticity
    ? { kind: "unresolved-chromaticity" }
    : profile;
}
