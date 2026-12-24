import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { digestOf } from "./digest.ts";
import { checkApproval, type ApprovalKey, type NonceStore } from "./approvals.ts";
import { closed, oneOf, str } from "./shape.ts";

interface Mark {
  schema: "generatedart.killswitch/v2";
  haltId: string;
}
const shape = closed({
  schema: oneOf("generatedart.killswitch/v2"),
  haltId: str(/^[0-9a-f]{32}$/),
});

/**
 * File-backed stop. One file names the latest halt and a second one names the
 * halt that was released. The system runs only while both name the same halt.
 *
 * `halt` and `release` never write the same file, so a halt that arrives during
 * a release cannot be overwritten, and no lock can delay a halt. Missing,
 * unreadable or malformed state reads as halted.
 *
 * If neither the record nor the files can be changed, as on a read-only disk, a
 * halt holds in this object only. Other processes keep running and must be
 * stopped by hand.
 */
export class KillSwitch {
  readonly #halt: string;
  readonly #released: string;
  /** Set until a halt is on disk. */
  #latched = false;
  constructor(file: string) {
    this.#halt = file;
    this.#released = `${file}.released`;
  }

  #read(file: string): string | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      return shape(parsed, "switch") ? null : (parsed as Mark).haltId;
    } catch {
      return null;
    }
  }

  get halted(): boolean {
    if (this.#latched) return true;
    // Release first: a halt between the two reads is then still seen.
    const released = this.#read(this.#released);
    return released === null || released !== this.#read(this.#halt);
  }

  #write(file: string, haltId: string): void {
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ schema: "generatedart.killswitch/v2", haltId }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    const dir = openSync(dirname(file), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }

  /**
   * Any principal may stop the system. When the record cannot be written, for
   * example on a full disk, both files are removed. That needs no space and
   * reads as halted. The error is still thrown, because a restart then needs a
   * new halt first.
   */
  halt(): void {
    this.#latched = true;
    try {
      this.#write(this.#halt, randomBytes(16).toString("hex"));
      this.#latched = false;
    } catch (err) {
      for (const file of [this.#released, this.#halt])
        try {
          rmSync(file, { force: true });
        } catch {
          // The other file may still go, and the latch holds in any case.
        }
      throw err;
    }
  }

  /**
   * The digest a human must sign to restart. It names this exact halt. Null when
   * the halt record is missing or damaged: call `halt` first.
   */
  releaseSubject(): string | null {
    const haltId = this.#latched ? null : this.#read(this.#halt);
    return haltId === null ? null : subjectOf(haltId);
  }

  release(
    approval: unknown,
    opts: {
      project: string;
      policyDigest: string;
      haltedBy: string;
      now: number;
      keys: readonly ApprovalKey[];
      revoked: ReadonlySet<string>;
      nonces: NonceStore;
    },
  ): string | null {
    const haltId = this.#latched ? null : this.#read(this.#halt);
    if (haltId === null) return "NO_HALT_RECORD";
    const failure = checkApproval(
      approval,
      {
        project: opts.project,
        tool: "runtime.release",
        subjectDigest: subjectOf(haltId),
        policyDigest: opts.policyDigest,
        author: opts.haltedBy,
        reviewer: undefined,
        now: opts.now,
      },
      opts.keys,
      opts.revoked,
      opts.nonces,
    );
    if (failure) return failure;
    this.#write(this.#released, haltId);
    // A newer halt may have arrived. It stands, and the caller is told.
    return this.halted ? "HALTED_AGAIN" : null;
  }
}

const subjectOf = (haltId: string) => digestOf({ action: "release-killswitch", haltId });
