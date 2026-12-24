import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import {
  type EvidenceRecord,
  parseJsonl,
  serializeJsonl,
  type Sha256,
} from "@generatedart/contracts";
import { isNotFound, StoreError } from "./digest-store.ts";

/**
 * Append-only canonical JSONL. This is the durable form of evidence. Indexes are derived.
 * One process writes at a time: the caller holds whatever lock enforces that.
 */
export class RecordLog {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  #bytes(): Buffer {
    try {
      return readFileSync(this.path);
    } catch (error) {
      if (isNotFound(error)) return Buffer.alloc(0);
      throw error;
    }
  }

  read(): EvidenceRecord[] {
    const bytes = this.#bytes();
    if (bytes.length > 0 && bytes.at(-1) !== 0x0a) {
      throw new StoreError("torn_log", "last append was interrupted; run recover");
    }
    return parseJsonl(bytes);
  }

  /** Appends records not already present, in one durable write. Returns the digests added. */
  append(records: readonly EvidenceRecord[]): Sha256[] {
    const known = new Set(this.read().map((record) => record.digest));
    const added = records.filter((record) => {
      if (known.has(record.digest)) return false;
      known.add(record.digest);
      return true;
    });
    if (added.length === 0) return [];
    const bytes = Buffer.from(serializeJsonl(added));
    const fd = openSync(this.path, "a", 0o600);
    try {
      const before = fstatSync(fd).size;
      try {
        for (let sent = 0; sent < bytes.length;) sent += writeSync(fd, bytes, sent);
        fsyncSync(fd);
      } catch (error) {
        ftruncateSync(fd, before);
        throw error;
      }
    } finally {
      closeSync(fd);
    }
    return added.map((record) => record.digest);
  }

  /**
   * Drops an unterminated final line left by an interrupted append and returns its size.
   * Damage anywhere else is not repaired and still fails to read.
   */
  recover(): number {
    const bytes = this.#bytes();
    const end = bytes.lastIndexOf(0x0a) + 1;
    const torn = bytes.length - end;
    if (torn > 0) {
      const fd = openSync(this.path, constants.O_WRONLY);
      try {
        ftruncateSync(fd, end);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    return torn;
  }
}
