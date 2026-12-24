import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Sha256 } from "@generatedart/contracts";

/** A credential as the remote sees it. It is checked on every call. */
export interface Access {
  readonly mayWrite: boolean;
  readonly expiresAt: string;
}

export type RemoteErrorCode = "access_denied" | "access_expired" | "unavailable";

export class RemoteError extends Error {
  override readonly name = "RemoteError";
  readonly code: RemoteErrorCode;
  constructor(code: RemoteErrorCode, operation: string) {
    super(`${code}: ${operation}`);
    this.code = code;
  }
}

/**
 * Called around every remote call. Throwing `before` means the call never arrived. Throwing
 * `after` means it took effect and the answer was lost, which the caller cannot tell apart.
 */
export type Fault = (operation: string, when: "before" | "after") => void;

export interface RemoteOptions {
  readonly now: () => string;
  readonly access: () => Access;
  readonly fault?: Fault;
  /** Retries after the first delivery before a message goes to the dead-letter queue. */
  readonly maxRetries?: number;
}

/** What a provider would bill for. */
export interface Usage {
  objectWrites: number;
  objectReads: number;
  /** Table rows only. A provider also counts index rows. */
  rowsWritten: number;
  queueOperations: number;
}

export interface Message {
  readonly id: string;
  readonly digest: Sha256;
}

interface Queued extends Message {
  attempts: number;
}

type Statement = readonly [sql: string, ...values: SQLInputValue[]];

const SCHEMA = `
  CREATE TABLE blobs (
    digest TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('record', 'artifact')),
    byte_length INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'admitted', 'withdrawn'))
  ) STRICT;
  CREATE TABLE admissions (
    digest TEXT PRIMARY KEY REFERENCES blobs (digest),
    message TEXT NOT NULL,
    at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE checkpoints (
    seq INTEGER PRIMARY KEY,
    digest TEXT NOT NULL,
    proof TEXT NOT NULL
  ) STRICT;
`;

/**
 * In-memory stand-ins for an object store, a SQL database and a queue, with the documented
 * limits that matter here: conditional writes are atomic, a batch is one transaction, no
 * transaction spans two services, and a message can arrive more than once. It opens no
 * connection and holds no product binding.
 */
export class SimulatedRemote {
  readonly #options: RemoteOptions;
  readonly #objects = new Map<string, Uint8Array>();
  readonly #db = new DatabaseSync(":memory:");
  readonly #queue: Queued[] = [];
  readonly #dead: Message[] = [];
  #messages = 0;
  readonly usage: Usage = { objectWrites: 0, objectReads: 0, rowsWritten: 0, queueOperations: 0 };

  constructor(options: RemoteOptions) {
    this.#options = options;
    this.#db.exec(SCHEMA);
  }

  now(): string {
    return this.#options.now();
  }

  #call<T>(operation: string, writes: boolean, effect: () => T): T {
    const { expiresAt, mayWrite } = this.#options.access();
    if (expiresAt <= this.now()) throw new RemoteError("access_expired", operation);
    if (writes && !mayWrite) throw new RemoteError("access_denied", operation);
    this.#options.fault?.(operation, "before");
    const result = effect();
    this.#options.fault?.(operation, "after");
    return result;
  }

  /** Stores the bytes if the key is absent, or still holds `replaces`. Returns whether it did. */
  put(key: string, bytes: Uint8Array, replaces: Uint8Array | null = null): boolean {
    return this.#call("object.put", true, () => {
      this.usage.objectWrites++;
      const etag = (value: Uint8Array | null | undefined) =>
        value ? createHash("md5").update(value).digest("hex") : null;
      if (etag(this.#objects.get(key)) !== etag(replaces)) return false;
      this.#objects.set(key, Uint8Array.from(bytes));
      return true;
    });
  }

  get(key: string): Uint8Array | null {
    return this.#call("object.get", false, () => {
      this.usage.objectReads++;
      const bytes = this.#objects.get(key);
      return bytes === undefined ? null : Uint8Array.from(bytes);
    });
  }

  delete(key: string): void {
    this.#call("object.delete", true, () => this.#objects.delete(key));
  }

  /** All statements or none. */
  batch(...statements: Statement[]): void {
    this.#call("db.batch", true, () => {
      this.#db.exec("BEGIN");
      try {
        for (const [sql, ...values] of statements) {
          this.usage.rowsWritten += Number(this.#db.prepare(sql).run(...values).changes);
        }
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  query(...[sql, ...values]: Statement): Record<string, unknown>[] {
    return this.#call("db.query", false, () => this.#db.prepare(sql).all(...values));
  }

  send(digest: Sha256): void {
    this.#call("queue.send", true, () => {
      this.usage.queueOperations++;
      this.#queue.push({ id: `m${++this.#messages}`, digest, attempts: 0 });
    });
  }

  /**
   * The next message, or null when none is left. It stays queued until it is acknowledged,
   * and moves to the dead-letter queue once its retries are used up.
   */
  receive(): Message | null {
    return this.#call("queue.receive", true, () => {
      for (;;) {
        const message = this.#queue.shift();
        if (message === undefined) return null;
        const { id, digest } = message;
        this.usage.queueOperations++;
        if (message.attempts > (this.#options.maxRetries ?? 3)) {
          this.#dead.push({ id, digest });
          continue;
        }
        message.attempts++;
        this.#queue.push(message);
        return { id, digest };
      }
    });
  }

  acknowledge(id: string): void {
    this.#call("queue.ack", true, () => {
      this.usage.queueOperations++;
      const at = this.#queue.findIndex((message) => message.id === id);
      if (at !== -1) this.#queue.splice(at, 1);
    });
  }

  /** Messages that were given up on. A provider deletes these after a few days. */
  get deadLetters(): readonly Message[] {
    return this.#dead;
  }

  /** Test access that skips credentials and faults, as an outage or an attacker would. */
  readonly tamper = {
    objects: this.#objects,
    execute: (sql: string) => {
      this.#db.exec(sql);
    },
    loseQueue: () => {
      this.#queue.length = 0;
    },
  };
}
