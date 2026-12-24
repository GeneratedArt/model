import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { type Sha256, sha256 } from "@generatedart/contracts";
import { openPrivateFile, requireOutsideWorkTree } from "./data-dir.ts";

export type StoreErrorCode =
  "not_found" | "corrupt" | "invalid_digest" | "torn_log" | "older_version" | "invalid_time";

export class StoreError extends Error {
  override readonly name = "StoreError";
  readonly code: StoreErrorCode;
  constructor(code: StoreErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Makes a created, renamed or removed name durable. Some systems cannot open a directory. */
export function syncDirectory(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch {
    // Not supported here.
  } finally {
    closeSync(fd);
  }
}

/** Writes through a temporary file so readers see the old content or the new, never a part. */
export function writeAtomic(path: string, bytes: string | Uint8Array): void {
  requireOutsideWorkTree(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openPrivateFile(temporary, "wx");
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Content-addressed bytes on local disk. Every read is verified against its digest. */
export class DigestStore {
  readonly #root: string;

  constructor(root: string) {
    requireOutsideWorkTree(root);
    this.#root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  #path(digest: Sha256): string {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new StoreError("invalid_digest", "not a SHA-256 digest");
    }
    const hex = digest.slice(7);
    return join(this.#root, hex.slice(0, 2), hex.slice(2));
  }

  /** Idempotent. A corrupt copy of the same object is replaced. */
  put(bytes: Uint8Array): Sha256 {
    const digest = sha256(bytes);
    if (!this.verify(digest)) {
      const path = this.#path(digest);
      mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
      writeAtomic(path, bytes);
    }
    return digest;
  }

  get(digest: Sha256): Uint8Array {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(this.#path(digest));
    } catch (error) {
      if (isNotFound(error)) throw new StoreError("not_found", "object is not stored");
      throw error;
    }
    if (sha256(bytes) !== digest) throw new StoreError("corrupt", "object fails its digest");
    return bytes;
  }

  /** True only when the object is present and intact. */
  verify(digest: Sha256): boolean {
    try {
      this.get(digest);
      return true;
    } catch (error) {
      if (error instanceof StoreError && error.code !== "invalid_digest") return false;
      throw error;
    }
  }

  delete(digest: Sha256): void {
    rmSync(this.#path(digest), { force: true });
  }

  /** Digests by file name, sorted. Presence only: use `verify` for integrity. */
  list(): Sha256[] {
    return readdirSync(this.#root)
      .filter((prefix) => /^[0-9a-f]{2}$/.test(prefix))
      .flatMap((prefix) =>
        readdirSync(join(this.#root, prefix))
          .filter((rest) => /^[0-9a-f]{62}$/.test(rest))
          .map((rest) => `sha256:${prefix}${rest}`),
      )
      .sort();
  }
}
