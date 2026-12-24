import { type Cid, formatCid, parseCid, sha256Hex } from "./cid.ts";
import { IpfsError } from "./errors.ts";
import { assertSafePaths } from "./manifest.ts";
import { decodeNode, type Link, type Node } from "./unixfs.ts";

/** An untrusted block source, such as a provider, a gateway mirror or a disk. */
export type GetBlock = (cid: string) => Uint8Array | undefined;

export interface Limits {
  maxBytes: number;
  maxBlocks: number;
  maxDepth: number;
}

export const DEFAULT_LIMITS: Limits = { maxBytes: 256 * 2 ** 20, maxBlocks: 100_000, maxDepth: 32 };

/**
 * Reads UnixFS content and hashes every block before using it. The limits apply to each read, so that
 * many small reads of one release do not add up to a refusal.
 */
export class VerifiedReader {
  private readonly getBlock: GetBlock;
  private readonly limits: Limits;
  private readonly directories = new Map<string, Map<string, Link[]>>();
  private blocks = 0;
  private bytes = 0;

  constructor(getBlock: GetBlock, limits: Limits = DEFAULT_LIMITS) {
    this.getBlock = getBlock;
    this.limits = limits;
  }

  block(cid: Cid): Uint8Array {
    const text = formatCid(cid);
    const block = this.getBlock(text);
    if (block === undefined) throw new IpfsError("block_missing", text);
    this.blocks += 1;
    this.bytes += block.length;
    if (this.blocks > this.limits.maxBlocks || this.bytes > this.limits.maxBytes) {
      throw new IpfsError("limit_exceeded", text);
    }
    if (sha256Hex(block) !== cid.digest) throw new IpfsError("block_mismatch", text);
    return block;
  }

  private node(cid: Cid): Node {
    if (cid.codec === "raw") {
      return { kind: "file", data: this.block(cid), blockSizes: [], links: [] };
    }
    return decodeNode(this.block(cid));
  }

  /** The links of a directory by name. Recent ones are kept, or many reads would decode one again. */
  private directory(cid: Cid, path: string): Map<string, Link[]> {
    const text = formatCid(cid);
    const known = this.directories.get(text);
    if (known !== undefined) return known;
    const node = this.node(cid);
    if (node.kind !== "directory") throw new IpfsError("path_is_file", path);
    const links = Map.groupBy(node.links, (l) => l.name);
    const [oldest] = this.directories.keys();
    if (this.directories.size >= 8 && oldest !== undefined) this.directories.delete(oldest);
    this.directories.set(text, links);
    return links;
  }

  private content(node: Node, depth: number): Uint8Array {
    if (depth > this.limits.maxDepth) throw new IpfsError("limit_exceeded");
    const parts = node.links.map((link, i) => {
      const child = this.node(link.cid);
      if (child.kind !== "file") throw new IpfsError("block_malformed", formatCid(link.cid));
      const bytes = this.content(child, depth + 1);
      if (bytes.length !== node.blockSizes[i]) {
        throw new IpfsError("block_malformed", formatCid(link.cid));
      }
      return bytes;
    });
    return Buffer.concat([node.data, ...parts]);
  }

  /** The node at `<root>/<path>`. An empty path is the root itself. */
  lookup(root: string, path = ""): Node {
    this.blocks = 0;
    this.bytes = 0;
    let cid = parseCid(root);
    for (const segment of path === "" ? [] : path.split("/")) {
      const [link, ...others] = this.directory(cid, path).get(segment) ?? [];
      if (link === undefined) throw new IpfsError("path_not_found", path);
      if (others.length > 0) throw new IpfsError("block_malformed", path);
      cid = link.cid;
    }
    return this.node(cid);
  }

  readFile(root: string, path = ""): Uint8Array {
    const node = this.lookup(root, path);
    if (node.kind !== "file") throw new IpfsError("path_is_directory", path);
    return this.content(node, 0);
  }

  /** Every file below a directory root, fully read and verified. */
  readDirectory(root: string): Map<string, Uint8Array> {
    const files = new Map<string, Uint8Array>();
    const visit = (node: Node, prefix: string, depth: number): void => {
      if (depth > this.limits.maxDepth) throw new IpfsError("limit_exceeded", prefix);
      // A link may be called `..`, and some disks hold `A` and `a` as one file. Refused here, before
      // anyone writes these paths.
      if (node.links.every((l) => l.name !== "")) assertSafePaths(node.links.map((l) => l.name));
      for (const link of node.links) {
        const path = `${prefix}${link.name}`;
        if (link.name === "" || link.name.includes("/") || files.has(path)) {
          throw new IpfsError("block_malformed", path);
        }
        const child = this.node(link.cid);
        if (child.kind === "directory") visit(child, `${path}/`, depth + 1);
        else files.set(path, this.content(child, depth + 1));
      }
    };
    const node = this.lookup(root);
    if (node.kind !== "directory") throw new IpfsError("path_is_file");
    visit(node, "", 0);
    return files;
  }
}
