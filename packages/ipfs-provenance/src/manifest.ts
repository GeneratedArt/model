import { structuredDigest } from "@generatedart/contracts";
import { sha256Hex } from "./cid.ts";
import { IpfsError } from "./errors.ts";

export interface FileEntry {
  path: string;
  byteLength: number;
  sha256: string;
}

export interface FileManifest {
  files: FileEntry[];
  /** Digest over the sorted entries. Independent of archive format, ordering and CID parameters. */
  digest: string;
}

/** Deeper trees could not be read back either, see `DEFAULT_LIMITS.maxDepth`. */
const MAX_SEGMENTS = 32;

/**
 * Rejects paths that could leave the bundle or that two systems could read differently, including
 * names that differ only by case or Unicode normalisation.
 */
export function assertSafePaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const segments = path.split("/");
    if (segments.length > MAX_SEGMENTS) throw new IpfsError("limit_exceeded", "path depth");
    // eslint-disable-next-line no-control-regex
    const unsafe = /[\u0000-\u001f\u007f\\]/.test(path) || !path.isWellFormed();
    if (unsafe || segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new IpfsError("path_unsafe", JSON.stringify(path.slice(0, 80)));
    }
    const key = path.normalize("NFC").toLowerCase();
    if (seen.has(key)) throw new IpfsError("path_unsafe", path);
    seen.add(key);
  }
  for (const key of seen) {
    for (let at = key.indexOf("/"); at >= 0; at = key.indexOf("/", at + 1)) {
      if (seen.has(key.slice(0, at))) throw new IpfsError("path_unsafe", key.slice(0, at));
    }
  }
}

export function buildManifest(files: ReadonlyMap<string, Uint8Array>): FileManifest {
  assertSafePaths([...files.keys()]);
  const entries = [...files]
    .map(([path, bytes]) => ({
      path,
      byteLength: bytes.length,
      sha256: `sha256:${sha256Hex(bytes)}`,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files: entries, digest: structuredDigest("file-manifest/v1", entries) };
}
