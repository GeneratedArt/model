import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { digestOf, safeRelativePath, sha256 } from "@generatedart/security-policy";

export class InputRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

const isLinkOrFile = (err: unknown) =>
  ["ELOOP", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** Reads a regular file without following a link in the last component. */
export function readRegular(path: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new InputRejected("NOT_A_REGULAR_FILE");
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new InputRejected("NOT_A_REGULAR_FILE");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || stat.size > BigInt(maxBytes))
      throw new InputRejected("TOO_LARGE");
    const data = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, offset);
      if (count === 0) throw new InputRejected("FILE_CHANGED");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size > BigInt(maxBytes)) throw new InputRejected("TOO_LARGE");
    if (
      after.size !== stat.size ||
      after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs
    )
      throw new InputRejected("FILE_CHANGED");
    return data;
  } finally {
    closeSync(fd);
  }
}

/**
 * Copies the input so that the job sees a fixed set of bytes, whatever happens
 * to the source during the run. Links, devices and sockets are refused. The walk
 * holds each directory open and names its entries relative to that descriptor,
 * so a directory that is swapped for a link during the copy is not followed.
 */
export function snapshotInput(
  source: string,
  target: string | null,
  limits: { inputBytes: number; inputFiles: number },
): { digest: string; files: Set<string> } {
  const listing: [string, string][] = [];
  let bytes = 0;
  let count = 0;
  const walk = (path: string, relative: string) => {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (err) {
      throw isLinkOrFile(err) ? new InputRejected("NOT_A_DIRECTORY") : err;
    }
    try {
      copy(`/proc/self/fd/${fd}`, relative);
    } finally {
      closeSync(fd);
    }
  };
  const copy = (from: string, relative: string) => {
    if (target !== null) mkdirSync(join(target, relative), { recursive: true, mode: 0o755 });
    const entries = readdirSync(from, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    // Nonempty directories are implicit in their descendants. Empty ones need
    // their own entry because their presence can affect execution.
    if (relative && entries.length === 0) listing.push([`${relative}/`, sha256("directory/v1")]);
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (safeRelativePath(path) === null) throw new InputRejected("BAD_PATH");
      if (++count > limits.inputFiles) throw new InputRejected("TOO_MANY_FILES");
      if (entry.isDirectory()) {
        walk(join(from, entry.name), path);
        continue;
      }
      const data = readRegular(join(from, entry.name), limits.inputBytes - bytes);
      bytes += data.length;
      if (target !== null) {
        const fd = openSync(join(target, path), "wx", 0o444);
        try {
          fchmodSync(fd, 0o444);
          for (let at = 0; at < data.length;) at += writeSync(fd, data, at);
        } finally {
          closeSync(fd);
        }
      }
      listing.push([path, sha256(data)]);
    }
  };
  // `resolve` drops a final slash, which would make the kernel follow a link.
  walk(resolve(source), "");
  return {
    digest: digestOf(listing),
    files: new Set(listing.map(([p]) => p).filter((p) => !p.endsWith("/"))),
  };
}
