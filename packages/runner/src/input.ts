import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { digestOf, safeRelativePath, sha256 } from "@generatedart/security-policy";

export class InputRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** Reads a regular file without following a link in the last component. */
export function readRegular(path: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new InputRejected("NOT_A_REGULAR_FILE");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new InputRejected("NOT_A_REGULAR_FILE");
    if (stat.size > maxBytes) throw new InputRejected("TOO_LARGE");
    const data = readFileSync(fd);
    if (data.length > maxBytes) throw new InputRejected("TOO_LARGE");
    return data;
  } finally {
    closeSync(fd);
  }
}

/**
 * Copies the input so that the job sees a fixed set of bytes, whatever happens
 * to the source during the run. Links, devices and sockets are refused.
 */
export function snapshotInput(
  source: string,
  target: string,
  limits: { inputBytes: number; inputFiles: number },
): { digest: string; files: Set<string> } {
  const listing: [string, string][] = [];
  let bytes = 0;
  let count = 0;
  const walk = (relative: string) => {
    const from = join(source, relative);
    if (!lstatSync(from).isDirectory()) throw new InputRejected("NOT_A_DIRECTORY");
    mkdirSync(join(target, relative), { recursive: true, mode: 0o755 });
    for (const entry of readdirSync(from, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (safeRelativePath(path) === null) throw new InputRejected("BAD_PATH");
      if (++count > limits.inputFiles) throw new InputRejected("TOO_MANY_FILES");
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      const data = readRegular(join(source, path), limits.inputBytes - bytes);
      bytes += data.length;
      const fd = openSync(join(target, path), "wx", 0o444);
      try {
        fchmodSync(fd, 0o444);
        for (let at = 0; at < data.length;) at += writeSync(fd, data, at);
      } finally {
        closeSync(fd);
      }
      listing.push([path, sha256(data)]);
    }
  };
  walk("");
  return { digest: digestOf(listing), files: new Set(listing.map(([p]) => p)) };
}
