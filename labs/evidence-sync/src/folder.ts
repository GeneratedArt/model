import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "@generatedart/contracts";
import { DigestStore, StoreError, writeAtomic } from "@generatedart/evidence-store";
import {
  type Authenticator,
  type Backup,
  type Head,
  nextCheckpoint,
  plan,
  type Source,
  SyncError,
} from "./checkpoint.ts";

/**
 * The alternative to a remote: the same checkpoint in a second folder, such as an encrypted
 * external disk. The checkpoint is written last, so an interrupted copy leaves the old one.
 */
export function copyToFolder(
  source: Source,
  dir: string,
  authenticator: Authenticator,
  trusted: Head | null,
  now: string,
): Head {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const planned = plan(source);
  const next = nextCheckpoint(planned, folderBackup(dir).latest(), trusted, now, authenticator);
  const objects = new DigestStore(join(dir, "objects"));
  for (const blob of planned.blobs) {
    if (objects.put(blob.bytes()) !== blob.digest) {
      throw new SyncError("digest_mismatch", "local copy is damaged");
    }
  }
  if (next.isNew) {
    const checkpoint = Buffer.from(next.stored.bytes).toString("utf8");
    const file = JSON.stringify({ checkpoint, proof: next.stored.proof });
    writeAtomic(join(dir, "checkpoint.json"), file);
  }
  for (const digest of source.withdrawn) objects.delete(digest);
  return next.head;
}

export function folderBackup(dir: string): Backup {
  const path = join(dir, "checkpoint.json");
  return {
    latest: () => {
      if (!existsSync(path)) return null;
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      const { checkpoint, proof } = isPlainObject(value) ? value : {};
      if (typeof checkpoint !== "string" || typeof proof !== "string") {
        throw new SyncError("unsupported_checkpoint", "unknown file shape");
      }
      return { bytes: Buffer.from(checkpoint), proof };
    },
    read: (digest) => {
      try {
        return new DigestStore(join(dir, "objects")).get(digest);
      } catch (error) {
        // Damaged is as good as absent: neither can be restored.
        if (error instanceof StoreError) return null;
        throw error;
      }
    },
  };
}
