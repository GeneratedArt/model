import { type Cid, cidBytes, cidFromBytes } from "./cid.ts";
import { IpfsError } from "./errors.ts";

/** Minimal DAG-PB and UnixFS v1 codec for plain files and directories. */

export interface Link {
  cid: Cid;
  name: string;
  /** Cumulative encoded size of the linked DAG, as declared by the importer. */
  size: number;
}

export interface Node {
  kind: "file" | "directory";
  /** Bytes held in this node. Empty when the content is in children. */
  data: Uint8Array;
  /** Declared content length of each child, in link order. Files only. */
  blockSizes: number[];
  links: Link[];
}

const TYPE = { directory: 1, file: 2 } as const;

function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= 128) {
    out.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  return [...out, rest];
}

const bytesField = (field: number, bytes: Uint8Array): Buffer =>
  Buffer.concat([Buffer.from([(field << 3) | 2, ...varint(bytes.length)]), bytes]);
const intField = (field: number, value: number): Buffer =>
  Buffer.from([field << 3, ...varint(value)]);

export function encodeNode(node: Node): Uint8Array {
  const total = node.data.length + node.blockSizes.reduce((sum, n) => sum + n, 0);
  const unixfs = Buffer.concat([
    intField(1, TYPE[node.kind]),
    ...(node.data.length > 0 ? [bytesField(2, node.data)] : []),
    ...(node.kind === "file" ? [intField(3, total)] : []),
    ...node.blockSizes.map((size) => intField(4, size)),
  ]);
  const links = node.links.map((link) =>
    bytesField(
      2,
      Buffer.concat([
        bytesField(1, cidBytes(link.cid)),
        bytesField(2, Buffer.from(link.name, "utf8")),
        intField(3, link.size),
      ]),
    ),
  );
  return Buffer.concat([...links, bytesField(1, unixfs)]);
}

type Field = [field: number, value: number | Uint8Array];

function readFields(bytes: Uint8Array): Field[] {
  let at = 0;
  const readVarint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 7; shift++) {
      const byte = bytes[at++];
      if (byte === undefined) throw new IpfsError("block_malformed");
      value += (byte & 127) * 128 ** shift;
      if (byte < 128) return value;
    }
    throw new IpfsError("block_malformed");
  };
  const out: Field[] = [];
  while (at < bytes.length) {
    const tag = readVarint();
    const value = readVarint();
    if ((tag & 7) === 0) out.push([tag >> 3, value]);
    else if ((tag & 7) === 2) {
      if (at + value > bytes.length) throw new IpfsError("block_malformed");
      out.push([tag >> 3, bytes.subarray(at, at + value)]);
      at += value;
    } else throw new IpfsError("block_malformed");
  }
  return out;
}

const last = (fields: Field[], field: number): number | Uint8Array | undefined =>
  fields.findLast((f) => f[0] === field)?.[1];

function decodeLink(bytes: Uint8Array): Link {
  const fields = readFields(bytes);
  const hash = last(fields, 1);
  const name = last(fields, 2) ?? new Uint8Array();
  const size = last(fields, 3);
  if (!(hash instanceof Uint8Array) || !(name instanceof Uint8Array) || typeof size !== "number") {
    throw new IpfsError("block_malformed");
  }
  return { cid: cidFromBytes(hash), name: Buffer.from(name).toString("utf8"), size };
}

/**
 * Decodes a DAG-PB block. Symlinks, sharded directories and optional metadata are
 * `node_unsupported`. A block that does not re-encode to the same bytes is `block_malformed`, so
 * nothing is silently dropped.
 */
export function decodeNode(block: Uint8Array): Node {
  const outer = readFields(block);
  const payload = last(outer, 1);
  if (!(payload instanceof Uint8Array)) throw new IpfsError("node_unsupported");
  const fields = readFields(payload);
  const type = last(fields, 1);
  if ((type !== TYPE.directory && type !== TYPE.file) || fields.some(([field]) => field > 4)) {
    throw new IpfsError("node_unsupported");
  }
  const data = last(fields, 2) ?? new Uint8Array();
  if (!(data instanceof Uint8Array)) throw new IpfsError("block_malformed");
  const node: Node = {
    kind: type === TYPE.file ? "file" : "directory",
    data,
    blockSizes: fields.flatMap(([f, v]) => (f === 4 && typeof v === "number" ? [v] : [])),
    links: outer.flatMap(([f, v]) => (f === 2 && v instanceof Uint8Array ? [decodeLink(v)] : [])),
  };
  const childSizes = node.kind === "file" ? node.links.length : 0;
  if (node.blockSizes.length !== childSizes || !Buffer.from(encodeNode(node)).equals(block)) {
    throw new IpfsError("block_malformed");
  }
  return node;
}
