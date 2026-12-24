import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "@generatedart/contracts";
import { DigestStore, openDataDir, StoreError, writeAtomic } from "@generatedart/evidence-store";
import {
  type Authenticator,
  type Backup,
  type Head,
  nextCheckpoint,
  openCheckpoint,
  plan,
  type PublishOptions,
  requireRestorable,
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
  options: PublishOptions,
  now: string,
): Head {
  openDataDir(dir);
  const planned = plan(source);
  const next = nextCheckpoint(planned, folderBackup(dir), options, now, authenticator);
  const objects = new DigestStore(join(dir, "objects"));
  for (const blob of planned.blobs) {
    if (objects.put(blob.bytes()) !== blob.digest) {
      throw new SyncError("digest_mismatch", "local copy is damaged");
    }
  }
  requireRestorable(planned, folderBackup(dir));
  if (next.isNew) {
    const checkpoint = Buffer.from(next.stored.bytes).toString("utf8");
    const file = JSON.stringify({ checkpoint, proof: next.stored.proof });
    writeAtomic(join(dir, "checkpoint.json"), file);
  }
  const { checkpoint } = openCheckpoint(next.stored, authenticator);
  for (const digest of checkpoint.withdrawn) objects.delete(digest);
  return next.head;
}

export function folderBackup(dir: string): Backup {
  const path = join(dir, "checkpoint.json");
  return {
    latest: () => {
      if (!existsSync(path)) return null;
      let value: unknown;
      try {
        value = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new SyncError("damaged", "checkpoint file is not readable");
      }
      const { checkpoint, proof } = isPlainObject(value) ? value : {};
      if (typeof checkpoint !== "string" || typeof proof !== "string") {
        throw new SyncError("unsupported_checkpoint", "unknown file shape");
      }
      return { bytes: Buffer.from(checkpoint), proof };
    },
    // The file holds only the newest one. A rebuild numbers past the trusted head.
    lastSeq: () => 0,
    // The checkpoint is written before anything is deleted, so it always says so itself.
    isWithdrawn: () => false,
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
