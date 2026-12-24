import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openPrivateDatabase } from "@generatedart/evidence-store";

/** Goes up with every change to the tables. A file of another format is refused as a whole. */
const FORMAT = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS manifests (
  kind TEXT NOT NULL, subject TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL,
  envelope TEXT NOT NULL, revokedAt TEXT, reason TEXT,
  PRIMARY KEY (kind, subject, revision)
) STRICT;
CREATE TABLE IF NOT EXISTS credentials (
  alias TEXT PRIMARY KEY, record TEXT NOT NULL, active INTEGER, revokedAt TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS generations (
  alias TEXT NOT NULL REFERENCES credentials(alias), generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('staged', 'verified', 'active', 'retired')),
  fingerprint TEXT, verifiedAt TEXT, notBefore TEXT, expiresOn TEXT,
  -- How many checks were started, so that a late answer to an old one is recognised.
  checks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (alias, generation)
) STRICT;
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, digest TEXT NOT NULL, envelope TEXT NOT NULL,
  consumedAt TEXT, consumedBy TEXT, revokedAt TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS events (
  project TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE,
  prior TEXT NOT NULL, bodyDigest TEXT NOT NULL, digest TEXT NOT NULL, body TEXT,
  PRIMARY KEY (project, seq)
) STRICT;
-- One row per intent. "outcome" is null until a result or a reading settles it. Derived from the
-- chain, and compared with it by verify(). "signedAt" is set when its one request was signed, which the chain says too.
CREATE TABLE IF NOT EXISTS changes (
  id TEXT PRIMARY KEY REFERENCES events(id), project TEXT NOT NULL, requestId TEXT NOT NULL,
  principalId TEXT NOT NULL, approvalRef TEXT NOT NULL, operationId TEXT NOT NULL, target TEXT NOT NULL,
  beforeDigest TEXT, signedAt TEXT, outcome TEXT
) STRICT;
-- While nobody knows how a change ended, nothing else may be started on the same target.
CREATE UNIQUE INDEX IF NOT EXISTS open_change ON changes (project, target) WHERE outcome IS NULL;
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`;

export type Row = Record<string, unknown>;

/**
 * The one private database of this lane. Grants, credential states, approvals and receipts share
 * it, because a request is signed only if all four agree at that moment.
 * It holds no token. It does hold provider IDs, inside signed resource maps.
 */
export class IdentityStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = openPrivateDatabase(path);
    this.#db.exec("PRAGMA busy_timeout = 5000");
    try {
      this.transaction(() => {
        const format = this.get("PRAGMA user_version")?.["user_version"];
        const tables = this.get("SELECT count(*) AS n FROM sqlite_master")?.["n"];
        if (format !== FORMAT && tables !== 0) throw new Error("identity store: unknown format");
        this.#db.exec(SCHEMA);
        this.#db.exec(`PRAGMA user_version = ${FORMAT}`);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /** Takes the write lock at once, so what the body reads is still true when it writes. */
  transaction<T>(body: () => T): T {
    if (this.#db.isTransaction) return body();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const out = body();
      this.#db.exec("COMMIT");
      return out;
    } catch (error) {
      this.#rollback();
      throw error;
    }
  }

  /** SQLite has already rolled back after some errors, such as a full disk. */
  #rollback(): void {
    if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
  }

  get(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...values);
  }
  all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...values);
  }
  /** Returns how many rows changed. */
  run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...values).changes);
  }
  close(): void {
    this.#db.close();
  }
}
