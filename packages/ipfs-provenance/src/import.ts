import { type Cid, cidBytes, cidFor, type Codec, formatCid } from "./cid.ts";
import { IpfsError } from "./errors.ts";
import { assertSafePaths } from "./manifest.ts";
import { encodeNode, type Link, type Node } from "./unixfs.ts";

/**
 * Everything that changes a CID for the same bytes. There is no default: a CID without its
 * parameters cannot be recomputed, so an approval has to record all four.
 */
export interface ImportParameters {
  cidVersion: 0 | 1;
  rawLeaves: boolean;
  chunkSize: number;
  maxLinks: number;
}

/** `ipfs add` defaults for each CID version before Kubo's 2025 profile change. */
export const PROFILES = {
  "legacy-v0": { cidVersion: 0, rawLeaves: false, chunkSize: 262_144, maxLinks: 174 },
  "legacy-v1": { cidVersion: 1, rawLeaves: true, chunkSize: 262_144, maxLinks: 174 },
} as const satisfies Record<string, ImportParameters>;

/** Above this estimate common importers shard a directory (HAMT), which gives a different CID. */
const SHARD_THRESHOLD = 262_144;

export type Files = ReadonlyMap<string, Uint8Array>;
export type Blocks = Map<string, Uint8Array>;

export interface Imported {
  root: string;
  blocks: Blocks;
}

function assertParameters(p: ImportParameters): void {
  const ok =
    Number.isSafeInteger(p.chunkSize) &&
    p.chunkSize > 0 &&
    Number.isSafeInteger(p.maxLinks) &&
    p.maxLinks > 1 &&
    !(p.cidVersion === 0 && p.rawLeaves);
  if (!ok) throw new IpfsError("parameters_invalid");
}

interface Stored {
  cid: Cid;
  /** Content bytes below this node. */
  length: number;
  /** Encoded bytes of this node and everything below it. */
  size: number;
}

class Importer {
  readonly blocks: Blocks = new Map();
  readonly parameters: ImportParameters;

  constructor(parameters: ImportParameters) {
    assertParameters(parameters);
    this.parameters = parameters;
  }

  private put(codec: Codec, block: Uint8Array, length: number, below: number): Stored {
    const cid = cidFor(this.parameters.cidVersion, codec, block);
    this.blocks.set(formatCid(cid), block);
    return { cid, length, size: block.length + below };
  }

  private putNode(node: Node, length: number): Stored {
    const below = node.links.reduce((sum, link) => sum + link.size, 0);
    return this.put("dag-pb", encodeNode(node), length, below);
  }

  file(bytes: Uint8Array): Stored {
    const { chunkSize, maxLinks, rawLeaves } = this.parameters;
    let level: Stored[] = [];
    for (let at = 0; at === 0 || at < bytes.length; at += chunkSize) {
      const data = bytes.subarray(at, at + chunkSize);
      level.push(
        rawLeaves
          ? this.put("raw", data, data.length, 0)
          : this.putNode({ kind: "file", data, blockSizes: [], links: [] }, data.length),
      );
    }
    while (level.length > 1) {
      const parents: Stored[] = [];
      for (let at = 0; at < level.length; at += maxLinks) {
        const children = level.slice(at, at + maxLinks);
        const blockSizes = children.map((c) => c.length);
        const links = children.map((c) => ({ cid: c.cid, name: "", size: c.size }));
        const length = blockSizes.reduce((sum, n) => sum + n, 0);
        parents.push(
          this.putNode({ kind: "file", data: new Uint8Array(), blockSizes, links }, length),
        );
      }
      level = parents;
    }
    const [root] = level;
    if (root === undefined) throw new IpfsError("parameters_invalid");
    return root;
  }

  directory(files: Files): Stored {
    const entries = new Map<string, Stored>();
    const nested = new Map<string, Map<string, Uint8Array>>();
    for (const [path, bytes] of files) {
      const slash = path.indexOf("/");
      if (slash < 0) {
        entries.set(path, this.file(bytes));
        continue;
      }
      const name = path.slice(0, slash);
      const inner = nested.get(name) ?? new Map<string, Uint8Array>();
      nested.set(name, inner.set(path.slice(slash + 1), bytes));
    }
    for (const [name, inner] of nested) entries.set(name, this.directory(inner));
    const links: Link[] = [...entries]
      .map(([name, stored]) => ({ cid: stored.cid, name, size: stored.size }))
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    const estimate = links.reduce(
      (sum, l) => sum + Buffer.byteLength(l.name) + cidBytes(l.cid).length,
      0,
    );
    if (estimate > SHARD_THRESHOLD) throw new IpfsError("node_unsupported", "sharded directory");
    return this.putNode({ kind: "directory", data: new Uint8Array(), blockSizes: [], links }, 0);
  }
}

export function importFile(bytes: Uint8Array, parameters: ImportParameters): Imported {
  const importer = new Importer(parameters);
  return { root: formatCid(importer.file(bytes).cid), blocks: importer.blocks };
}

/** Imports relative paths as one directory root. Empty directories are not represented. */
export function importDirectory(files: Files, parameters: ImportParameters): Imported {
  assertSafePaths([...files.keys()]);
  const importer = new Importer(parameters);
  return { root: formatCid(importer.directory(files).cid), blocks: importer.blocks };
}
