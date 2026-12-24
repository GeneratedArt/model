import { createHash } from "node:crypto";
import { IpfsError } from "./errors.ts";

export type Codec = "raw" | "dag-pb";

/** Only SHA-256 multihashes and the two codecs UnixFS uses. Anything else is refused, not guessed. */
export interface Cid {
  version: 0 | 1;
  codec: Codec;
  /** Lowercase hex of the 32-byte digest. */
  digest: string;
}

const CODEC_BYTE = { raw: 0x55, "dag-pb": 0x70 } as const;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function encodeBase58(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let out = "";
  for (; value > 0n; value /= 58n) out = BASE58.charAt(Number(value % 58n)) + out;
  return out;
}

function decodeBase58(text: string): Uint8Array {
  let value = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) throw new IpfsError("cid_invalid");
    value = value * 58n + BigInt(digit);
  }
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex");
}

function encodeBase32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32.charAt((buffer >> bits) & 31);
    }
    buffer &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32.charAt((buffer << (5 - bits)) & 31) : out;
}

function decodeBase32(text: string): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const digit = BASE32.indexOf(char);
    if (digit < 0) throw new IpfsError("cid_invalid");
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 255);
    }
    buffer &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

export function cidBytes(cid: Cid): Uint8Array {
  const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), Buffer.from(cid.digest, "hex")]);
  if (cid.version === 0) return multihash;
  return Buffer.concat([Buffer.from([1, CODEC_BYTE[cid.codec]]), multihash]);
}

export function formatCid(cid: Cid): string {
  const bytes = cidBytes(cid);
  return cid.version === 0 ? encodeBase58(bytes) : `b${encodeBase32(bytes)}`;
}

export function cidFromBytes(bytes: Uint8Array): Cid {
  const v0 = bytes[0] === 0x12;
  const header = v0 ? bytes.subarray(0, 2) : bytes.subarray(2, 4);
  if (!v0 && bytes[0] !== 1) throw new IpfsError("cid_invalid");
  const codec = v0
    ? "dag-pb"
    : bytes[1] === CODEC_BYTE.raw
      ? "raw"
      : bytes[1] === CODEC_BYTE["dag-pb"]
        ? "dag-pb"
        : null;
  if (codec === null || header[0] !== 0x12 || header[1] !== 0x20) {
    throw new IpfsError("cid_unsupported");
  }
  const digest = bytes.subarray(v0 ? 2 : 4);
  if (digest.length !== 32) throw new IpfsError("cid_invalid");
  return { version: v0 ? 0 : 1, codec, digest: Buffer.from(digest).toString("hex") };
}

/** Accepts canonical CIDv0 (base58btc) and CIDv1 (lowercase base32) text. */
export function parseCid(text: string): Cid {
  let bytes: Uint8Array;
  if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(text)) bytes = decodeBase58(text);
  else if (/^b[a-z2-7]{8,128}$/.test(text)) bytes = decodeBase32(text.slice(1));
  else throw new IpfsError("cid_invalid");
  const cid = cidFromBytes(bytes);
  if (formatCid(cid) !== text) throw new IpfsError("cid_invalid");
  return cid;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function cidFor(version: 0 | 1, codec: Codec, block: Uint8Array): Cid {
  if (version === 0 && codec !== "dag-pb") throw new IpfsError("parameters_invalid");
  return { version, codec, digest: sha256Hex(block) };
}
