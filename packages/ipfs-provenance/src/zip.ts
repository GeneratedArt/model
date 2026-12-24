import { crc32, inflateRawSync } from "node:zlib";
import { IpfsError } from "./errors.ts";
import { assertSafePaths } from "./manifest.ts";

export interface ZipLimits {
  maxEntries: number;
  maxTotalBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 10_000, maxTotalBytes: 256 * 2 ** 20 };

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const SYMLINK = 0o120000;
const FILE_TYPE = 0o170000;

const inBounds = (zip: Buffer, at: number, length: number): void => {
  if (at < 0 || at + length > zip.length) throw new IpfsError("zip_malformed");
};

/**
 * The last signature in the file has to be the end record, and its comment has to reach the end. A
 * comment that holds another end record is therefore refused.
 */
function findEnd(zip: Buffer): number {
  const at = zip.lastIndexOf("PK\u0005\u0006", undefined, "latin1");
  if (at < 0 || at + 22 > zip.length || at + 22 + zip.readUInt16LE(at + 20) !== zip.length) {
    throw new IpfsError("zip_malformed");
  }
  return at;
}

/** Field 0x7075 gives some readers another name for the same entry. */
function assertExtra(extra: Buffer): void {
  for (let at = 0; at < extra.length;) {
    if (at + 4 > extra.length) throw new IpfsError("zip_malformed", "extra field");
    if (extra.readUInt16LE(at) === 0x7075) throw new IpfsError("zip_unsafe", "second name");
    at += 4 + extra.readUInt16LE(at + 2);
    if (at > extra.length) throw new IpfsError("zip_malformed", "extra field");
  }
}

/** The first bytes identify a ZIP. Used to recognise an archive pinned where a directory belongs. */
export function looksLikeZip(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, 4));
  return head.length === 4 && [LOCAL, EOCD].includes(head.readUInt32LE(0));
}

/**
 * Unpacks a ZIP in memory. Refuses encryption, ZIP64, multiple disks, links, unsafe or ambiguous
 * paths, overlapping or unlisted entries, disagreeing headers, bad checksums and output above the
 * limits, so that two readers cannot see different files in one archive.
 */
export function readZip(input: Uint8Array, limits = DEFAULT_ZIP_LIMITS): Map<string, Uint8Array> {
  const zip = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const end = findEnd(zip);
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  if (count === 0xffff || start === 0xffffffff) throw new IpfsError("zip_unsupported", "zip64");
  if (zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== count) {
    throw new IpfsError("zip_unsupported", "multiple disks");
  }
  if (count > limits.maxEntries) throw new IpfsError("limit_exceeded", "entries");

  const files = new Map<string, Uint8Array>();
  const ranges: [number, number][] = [];
  let remaining = limits.maxTotalBytes;
  let at = start;
  for (let i = 0; i < count; i++) {
    inBounds(zip, at, 46);
    if (zip.readUInt32LE(at) !== CENTRAL) throw new IpfsError("zip_malformed");
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const offset = zip.readUInt32LE(at + 42);
    inBounds(zip, at + 46, nameLength);
    const nameBytes = zip.subarray(at + 46, at + 46 + nameLength);
    const name = nameBytes.toString("utf8");
    const extraAt = at + 46 + nameLength;
    const extraLength = zip.readUInt16LE(at + 30);
    inBounds(zip, extraAt, extraLength);
    assertExtra(zip.subarray(extraAt, extraAt + extraLength));
    at = extraAt + extraLength + zip.readUInt16LE(at + 32);

    if (!Buffer.from(name, "utf8").equals(nameBytes)) throw new IpfsError("zip_unsafe", "name");
    // Without flag 11 other readers may decode these bytes as another character set.
    if ((flags & 0x800) === 0 && /[\u0080-\uffff]/.test(name))
      throw new IpfsError("zip_unsafe", "name");
    if ((flags & 1) !== 0) throw new IpfsError("zip_unsupported", "encryption");
    if ((mode & FILE_TYPE) === SYMLINK) throw new IpfsError("zip_unsafe", name);
    const isDirectory = name.endsWith("/");
    if (isDirectory) {
      assertSafePaths([name.slice(0, -1)]);
      if (size !== 0) throw new IpfsError("zip_malformed", name);
    }
    if (files.has(name)) throw new IpfsError("zip_unsafe", name);
    remaining -= size;
    if (remaining < 0) throw new IpfsError("limit_exceeded", name);

    inBounds(zip, offset, 30);
    const localName = zip.readUInt16LE(offset + 26);
    const dataAt = offset + 30 + localName + zip.readUInt16LE(offset + 28);
    inBounds(zip, offset + 30, localName);
    inBounds(zip, dataAt, packed);
    const own = [14, 18, 22].map((field) => zip.readUInt32LE(offset + field));
    // With flag 3 the writer learnt these values late. The local copy is then zero.
    const deferred = (flags & 8) !== 0 && own.every((v) => v === 0);
    const sameSizes = deferred || (own[0] === crc && own[1] === packed && own[2] === size);
    const sameHeader =
      zip.readUInt32LE(offset) === LOCAL &&
      zip.readUInt16LE(offset + 6) === flags &&
      zip.readUInt16LE(offset + 8) === method &&
      sameSizes &&
      zip.subarray(offset + 30, offset + 30 + localName).equals(nameBytes);
    if (!sameHeader || dataAt + packed > start) throw new IpfsError("zip_malformed", name);
    assertExtra(zip.subarray(offset + 30 + localName, dataAt));
    let next = dataAt + packed;
    if ((flags & 8) !== 0) {
      // The descriptor repeats the late values, after an optional signature.
      if (next + 4 <= start && zip.readUInt32LE(next) === DESCRIPTOR) next += 4;
      const late = next + 12 <= start ? [0, 4, 8].map((n) => zip.readUInt32LE(next + n)) : [];
      if (late[0] !== crc || late[1] !== packed || late[2] !== size) {
        throw new IpfsError("zip_malformed", name);
      }
      next += 12;
    }
    ranges.push([offset, next]);

    const body = zip.subarray(dataAt, dataAt + packed);
    let bytes: Buffer;
    if (method === 0) bytes = Buffer.from(body);
    else if (method === 8) {
      try {
        const options = { maxOutputLength: Math.max(size, 1), info: true };
        const { buffer, engine } = inflateRawSync(body, options) as unknown as {
          buffer: Buffer;
          engine: { bytesWritten: number };
        };
        if (engine.bytesWritten !== body.length) throw new Error("trailing data");
        bytes = buffer;
      } catch {
        throw new IpfsError("zip_malformed", name);
      }
    } else throw new IpfsError("zip_unsupported", "compression method");
    if (bytes.length !== size || crc32(bytes) !== crc) throw new IpfsError("zip_malformed", name);
    if (!isDirectory) files.set(name, bytes);
  }
  if (at !== end) throw new IpfsError("zip_malformed");
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges.some(([from], i) => i > 0 && from < (ranges[i - 1]?.[1] ?? 0))) {
    throw new IpfsError("zip_unsafe", "overlapping entries");
  }
  // Bytes that no entry accounts for may be an entry that only some readers list.
  if (
    ranges.some(([from], i) => from !== (ranges[i - 1]?.[1] ?? 0)) ||
    (ranges.at(-1)?.[1] ?? 0) !== start
  ) {
    throw new IpfsError("zip_malformed", "unlisted bytes");
  }
  assertSafePaths([...files.keys()]);
  return files;
}
