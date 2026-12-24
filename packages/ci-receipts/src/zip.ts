import { crc32, inflateRawSync } from "node:zlib";
import { safeRelativePath } from "@generatedart/security-policy";
import { Reject } from "./reject.ts";

export interface ArchiveLimits {
  maxEntries: number;
  maxMemberBytes: number;
  maxTotalBytes: number;
  maxRatio: number;
}
export const CI_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 200,
  maxMemberBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxRatio: 200,
};

/** Small repetitive files compress extremely well and are harmless. */
const RATIO_FLOOR_BYTES = 64 * 1024;

const bad = (detail: string) => new Reject("ARCHIVE_MALFORMED", detail);

/**
 * Reads a ZIP into memory without touching the filesystem. The central and
 * local headers must agree and entries may not overlap, so two readers cannot
 * see different content in the same file.
 */
export function readZip(zip: Buffer, limits: ArchiveLimits): Map<string, Buffer> {
  if (zip.length < 22) throw bad("too short");
  const eocd = zip.length - 22;
  // No archive comment is allowed, which makes the end record unambiguous.
  if (zip.readUInt32LE(eocd) !== 0x06054b50 || zip.readUInt16LE(eocd + 20) !== 0)
    throw bad("end record");
  const count = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdStart = zip.readUInt32LE(eocd + 16);
  if (
    zip.readUInt16LE(eocd + 4) !== 0 ||
    zip.readUInt16LE(eocd + 6) !== 0 ||
    zip.readUInt16LE(eocd + 8) !== count
  ) {
    throw new Reject("ARCHIVE_UNSUPPORTED", "multi-disk");
  }
  if (count === 0xffff || cdSize === 0xffffffff || cdStart === 0xffffffff)
    throw new Reject("ARCHIVE_UNSUPPORTED", "zip64");
  if (count === 0) throw bad("empty");
  if (count > limits.maxEntries) throw new Reject("ARCHIVE_LIMIT", "entries");
  if (cdStart + cdSize !== eocd) throw bad("directory position");

  interface Entry {
    name: string;
    dir: boolean;
    method: number;
    flags: number;
    crc: number;
    packed: number;
    size: number;
    at: number;
  }
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let p = cdStart;
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || zip.readUInt32LE(p) !== 0x02014b50) throw bad("directory entry");
    const madeBy = zip.readUInt8(p + 5);
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    const unixMode = zip.readUInt32LE(p + 38) >>> 16;
    const end = p + 46 + nameLength + extraLength + commentLength;
    if (end > eocd) throw bad("directory entry length");
    const raw = decodeName(zip.subarray(p + 46, p + 46 + nameLength));
    if ((flags & 0x0800) === 0 && /[^\x20-\x7e]/.test(raw))
      throw new Reject("ARCHIVE_PATH", "name encoding is not declared");
    checkExtra(zip.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength));
    if (flags & ~0x080e) throw new Reject("ARCHIVE_UNSUPPORTED", "flags");
    if (method !== 0 && method !== 8) throw new Reject("ARCHIVE_UNSUPPORTED", "method");
    const type = unixMode & 0o170000;
    const dir = raw.endsWith("/");
    if (madeBy === 3 && type !== 0 && type !== (dir ? 0o040000 : 0o100000))
      throw new Reject("ARCHIVE_PATH", "not a regular file");
    const name = safeRelativePath(dir ? raw.slice(0, -1) : raw);
    if (name === null) throw new Reject("ARCHIVE_PATH");
    const fold = name.toLowerCase();
    if (seen.has(fold)) throw new Reject("ARCHIVE_DUPLICATE");
    seen.add(fold);
    const entry: Entry = {
      name,
      dir,
      method,
      flags,
      crc: zip.readUInt32LE(p + 16),
      packed: zip.readUInt32LE(p + 20),
      size: zip.readUInt32LE(p + 24),
      at: zip.readUInt32LE(p + 42),
    };
    if (dir && (entry.size !== 0 || entry.packed > 2)) throw bad("directory with content");
    if (entry.size > limits.maxMemberBytes) throw new Reject("ARCHIVE_LIMIT", "member size");
    total += entry.size;
    if (total > limits.maxTotalBytes) throw new Reject("ARCHIVE_LIMIT", "total size");
    if (entry.size > RATIO_FLOOR_BYTES && entry.size > entry.packed * limits.maxRatio)
      throw new Reject("ARCHIVE_LIMIT", "ratio");
    entries.push(entry);
    p = end;
  }
  if (p !== eocd) throw bad("directory size");

  // A file may not also be a directory prefix of another entry.
  const files = new Set(entries.filter((e) => !e.dir).map((e) => e.name.toLowerCase()));
  for (const e of entries) {
    const parts = e.name.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++)
      if (files.has(parts.slice(0, i).join("/"))) throw new Reject("ARCHIVE_DUPLICATE");
  }

  const out = new Map<string, Buffer>();
  let cursor = 0;
  for (const e of [...entries].sort((a, b) => a.at - b.at)) {
    if (e.at !== cursor) throw bad("gap or overlap");
    if (e.at + 30 > cdStart || zip.readUInt32LE(e.at) !== 0x04034b50) throw bad("local header");
    const streamed = (e.flags & 0x8) !== 0;
    const nameLength = zip.readUInt16LE(e.at + 26);
    const start = e.at + 30 + nameLength + zip.readUInt16LE(e.at + 28);
    const end = start + e.packed;
    if (end > cdStart) throw bad("data range");
    checkExtra(zip.subarray(e.at + 30 + nameLength, start));
    if (
      decodeName(zip.subarray(e.at + 30, e.at + 30 + nameLength)) !==
      (e.dir ? `${e.name}/` : e.name)
    )
      throw bad("names differ");
    if (zip.readUInt16LE(e.at + 6) !== e.flags || zip.readUInt16LE(e.at + 8) !== e.method)
      throw bad("headers differ");
    const local = [
      zip.readUInt32LE(e.at + 14),
      zip.readUInt32LE(e.at + 18),
      zip.readUInt32LE(e.at + 22),
    ];
    const central = [e.crc, e.packed, e.size];
    if (!local.every((v, i) => v === central[i] || (streamed && v === 0)))
      throw bad("sizes differ");
    cursor = end;
    if (streamed) {
      const signed = end + 4 <= cdStart && zip.readUInt32LE(end) === 0x08074b50;
      const at = signed ? end + 4 : end;
      if (at + 12 > cdStart || !central.every((v, i) => zip.readUInt32LE(at + i * 4) === v))
        throw bad("data descriptor");
      cursor = at + 12;
    }
    if (e.dir) continue;
    const packed = zip.subarray(start, end);
    let data: Buffer;
    if (e.method === 0) {
      if (e.packed !== e.size) throw bad("stored size");
      data = Buffer.from(packed);
    } else {
      try {
        const result = inflateRawSync(packed, {
          maxOutputLength: e.size + 1,
          info: true,
        }) as unknown as {
          buffer: Buffer;
          engine: { bytesWritten: number };
        };
        if (result.engine.bytesWritten !== packed.length) throw bad("trailing data");
        data = result.buffer;
      } catch (err) {
        if (err instanceof Reject) throw err;
        // The declared size was a lie, or the stream is damaged.
        throw (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE"
          ? new Reject("ARCHIVE_LIMIT", "expands past declared size")
          : bad("deflate");
      }
    }
    if (data.length !== e.size) throw bad("size");
    if (crc32(data) !== e.crc) throw new Reject("ARCHIVE_CRC");
    out.set(e.name, data);
  }
  if (cursor !== cdStart) throw bad("unlisted data");
  return out;
}

/** Some readers take the name from extra field 0x7075, so another name could hide there. */
function checkExtra(extra: Buffer): void {
  let at = 0;
  while (at < extra.length) {
    if (at + 4 > extra.length) throw new Reject("ARCHIVE_MALFORMED", "extra field");
    if (extra.readUInt16LE(at) === 0x7075) throw new Reject("ARCHIVE_PATH", "second name");
    at += 4 + extra.readUInt16LE(at + 2);
  }
  if (at !== extra.length) throw new Reject("ARCHIVE_MALFORMED", "extra field");
}

function decodeName(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Reject("ARCHIVE_PATH", "name encoding");
  }
}
