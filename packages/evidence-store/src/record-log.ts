import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type EvidenceRecord,
  parseJsonl,
  serializeRecord,
  type Sha256,
} from "@generatedart/contracts";
import { openPrivateFile, requireOutsideWorkTree, syncDirectory } from "./data-dir.ts";
import { isNotFound, StoreError } from "./digest-store.ts";

/**
 * Append-only canonical JSONL. This is the durable form of evidence. Indexes are derived.
 *
 * Records appended together may depend on each other, such as an approval and its revocation.
 * So the old length is written to a `.pending` file first. While that file exists the log
 * cannot be read or appended to, and `recover` returns to the old length. It also stops a
 * second writer, but it is not a lock: the caller still ensures there is only one.
 */
export class RecordLog {
  readonly path: string;
  readonly #pending: string;

  constructor(path: string) {
    requireOutsideWorkTree(path);
    this.path = path;
    this.#pending = `${path}.pending`;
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
    if (existsSync(this.#pending)) {
      throw new StoreError("torn_log", "an append is unfinished; run recover if none is running");
    }
    const bytes = this.#bytes();
    if (bytes.length > 0 && bytes.at(-1) !== 0x0a) {
      throw new StoreError("torn_log", "the last line is incomplete; run recover");
    }
    return parseJsonl(bytes);
  }

  /**
   * Appends the records not already present, all or none. Returns the digests added. The last
   * version of an ID is its current one, so a version older than that is refused: it could
   * bring back a claim that was revoked since. One of the same time is refused too, because
   * nothing says which of them is current.
   */
  append(records: readonly EvidenceRecord[]): Sha256[] {
    const known = new Set<Sha256>();
    const newest = new Map<string, string>();
    const note = (record: EvidenceRecord) => {
      known.add(record.digest);
      newest.set(`${record.project}/${record.id}`, record.createdAt);
    };
    // Before any digest is trusted: a changed record can still carry its old one.
    const texts = new Map(records.map((record) => [record, serializeRecord(record)]));
    this.read().forEach(note);
    const added = records.filter((record) => {
      if (known.has(record.digest)) return false;
      if (record.createdAt <= (newest.get(`${record.project}/${record.id}`) ?? "")) {
        throw new StoreError("older_version", "a version as new or newer is already stored");
      }
      note(record);
      return true;
    });
    if (added.length === 0) return [];
    const bytes = added.map((record) => `${texts.get(record) ?? ""}\n`).join("");
    const before = statSync(this.path, { throwIfNoEntry: false })?.size ?? 0;
    const pending = openPrivateFile(this.#pending, "wx");
    try {
      writeFileSync(pending, `${before}\n`);
      fsyncSync(pending);
    } finally {
      closeSync(pending);
    }
    syncDirectory(dirname(this.path));
    try {
      const fd = openPrivateFile(this.path, "a");
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      this.recover();
      throw error;
    }
    this.#settle();
    return added.map((record) => record.digest);
  }

  #settle(): void {
    rmSync(this.#pending, { force: true });
    syncDirectory(dirname(this.path));
  }

  /**
   * Undoes an interrupted append and returns how many bytes were dropped. Without a `.pending`
   * file it drops only an unterminated last line, for a log that was cut short some other way.
   * Damage anywhere else is not repaired and still fails to read.
   */
  recover(): number {
    const bytes = this.#bytes();
    const noted = existsSync(this.#pending) ? readFileSync(this.#pending, "utf8") : "";
    // A note that is itself incomplete was never followed by an append.
    const before = /^\d+\n$/.test(noted) ? Number(noted) : bytes.lastIndexOf(0x0a) + 1;
    const dropped = Math.max(0, bytes.length - before);
    if (dropped > 0) {
      const fd = openSync(this.path, constants.O_WRONLY);
      try {
        ftruncateSync(fd, before);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    this.#settle();
    return dropped;
  }
}
