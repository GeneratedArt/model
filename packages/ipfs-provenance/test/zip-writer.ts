import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
  deflate?: boolean;
  mode?: number;
  /** Overrides used to build hostile archives. */
  localName?: string;
  crc?: number;
  size?: number;
  flags?: number;
  /** Compressed bytes and method to write as they are. */
  raw?: Uint8Array;
  method?: number;
  /** Extra field bytes for both headers, and the data descriptor to write after the content. */
  extra?: Uint8Array;
  descriptor?: number[];
  /** Writes `[offset, value]` as uint32 into the local header only. */
  local?: [number, number][];
}

/** A small ZIP writer for fixtures. It writes whatever it is told, including broken archives. */
export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const localName = Buffer.from(e.localName ?? e.name);
    const body =
      e.raw !== undefined
        ? Buffer.from(e.raw)
        : e.deflate === true
          ? deflateRawSync(e.bytes)
          : Buffer.from(e.bytes);
    const extra = Buffer.from(e.extra ?? []);
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(e.flags ?? 0, 2);
    shared.writeUInt16LE(e.method ?? (e.deflate === true ? 8 : 0), 4);
    shared.writeUInt32LE(e.crc ?? crc32(e.bytes), 10);
    shared.writeUInt32LE(body.length, 14);
    shared.writeUInt32LE(e.size ?? e.bytes.length, 18);
    shared.writeUInt16LE(name.length, 22);
    shared.writeUInt16LE(extra.length, 24);
    const local = Buffer.concat([
      Buffer.from("PK\u0003\u0004"),
      shared,
      localName,
      extra,
      body,
      Buffer.from(Uint32Array.from(e.descriptor ?? []).buffer),
    ]);
    local.writeUInt16LE(localName.length, 26);
    for (const [at, value] of e.local ?? []) local.writeUInt32LE(value, at);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    centrals.push(
      Buffer.concat([
        Buffer.from("PK\u0001\u0002"),
        Buffer.from([20, 3]),
        shared,
        tail,
        name,
        extra,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.write("PK\u0005\u0006", "latin1");
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}
