import { randomUUID } from "node:crypto";
import { closeSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  type Claim,
  type Classification,
  CLASSIFICATIONS,
  classificationRank,
  type EvidenceRecord,
  isTimestamp,
  parseRecord,
  serializeRecord,
  type Sha256,
} from "@generatedart/contracts";
import { openPrivateFile, requireOutsideWorkTree } from "./data-dir.ts";
import { removeLeftovers, StoreError } from "./digest-store.ts";

const SCHEMA = `
  CREATE TABLE records (
    seq INTEGER PRIMARY KEY,
    digest TEXT NOT NULL UNIQUE,
    schema TEXT NOT NULL,
    id TEXT NOT NULL,
    project TEXT NOT NULL,
    classification INTEGER NOT NULL,
    current INTEGER NOT NULL,
    body TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX current_by_id ON records (project, id) WHERE current = 1;
  CREATE VIRTUAL TABLE claim_text USING fts5(statement, tokenize = 'unicode61');
`;

export interface SearchOptions {
  readonly project: string;
  readonly maxClassification: Classification;
  /** Claims expired at this instant are omitted. */
  readonly now: string;
  readonly limit?: number;
}

/** More words or characters than this make one query hold up the process. */
const MAX_WORDS = 64;
const MAX_LENGTH = 1000;

/** These scripts put no spaces between words, so each character is a word of its own. */
const spaced = (text: string): string =>
  text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " $& ");

/** The index also splits at an underscore, so one term can hold many words. */
const wordsIn = (term: string): number => spaced(term).match(/[\p{L}\p{N}]+/gu)?.length ?? 0;

/**
 * A disposable SQLite view of a record log. The last record for an ID is its current version.
 * Rebuilding from the same log always gives the same logical content.
 */
export class RecordIndex {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static #fill(db: DatabaseSync, records: Iterable<EvidenceRecord>): void {
    db.exec("BEGIN");
    db.exec(SCHEMA);
    const retire = db.prepare(
      "UPDATE records SET current = 0 WHERE project = ? AND id = ? AND current = 1",
    );
    const insert = db.prepare(
      "INSERT INTO records (digest, schema, id, project, classification, current, body) VALUES (?, ?, ?, ?, ?, 1, ?)",
    );
    const insertText = db.prepare("INSERT INTO claim_text (rowid, statement) VALUES (?, ?)");
    for (const record of records) {
      const body = serializeRecord(record);
      retire.run(record.project, record.id);
      const { lastInsertRowid } = insert.run(
        record.digest,
        record.schema,
        record.id,
        record.project,
        classificationRank(record.classification),
        body,
      );
      if (record.schema === "Claim") insertText.run(lastInsertRowid, spaced(record.statement));
    }
    db.exec("COMMIT");
  }

  static inMemory(records: Iterable<EvidenceRecord>): RecordIndex {
    const db = new DatabaseSync(":memory:");
    RecordIndex.#fill(db, records);
    return new RecordIndex(db);
  }

  /**
   * Builds beside the target and swaps it in, so a failed rebuild leaves the old index. Also
   * deletes what a killed rebuild left, so only one may run at a time.
   */
  static rebuild(path: string, records: Iterable<EvidenceRecord>): RecordIndex {
    requireOutsideWorkTree(path);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      removeLeftovers(path);
      closeSync(openPrivateFile(temporary, "wx"));
      const db = new DatabaseSync(temporary);
      try {
        RecordIndex.#fill(db, records);
      } finally {
        db.close();
      }
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      rmSync(`${temporary}-journal`, { force: true });
      throw error;
    }
    return new RecordIndex(new DatabaseSync(path, { readOnly: true }));
  }

  close(): void {
    this.#db.close();
  }

  #parse(rows: Record<string, unknown>[]): EvidenceRecord[] {
    return rows.map((row) => parseRecord(row["body"] as string));
  }

  getByDigest(digest: Sha256): EvidenceRecord | undefined {
    return this.#parse(
      this.#db.prepare("SELECT body FROM records WHERE digest = ?").all(digest),
    )[0];
  }

  getCurrent(project: string, id: string): EvidenceRecord | undefined {
    return this.#parse(
      this.#db
        .prepare("SELECT body FROM records WHERE project = ? AND id = ? AND current = 1")
        .all(project, id),
    )[0];
  }

  /**
   * Current, approved, unexpired claims of one project that contain every query term, best
   * match first. The scope is applied in the query itself, not to the results.
   */
  searchClaims(query: string, options: SearchOptions): Claim[] {
    if (!isTimestamp(options.now)) {
      // Compared as text, so any other form could make an expired claim look current.
      throw new StoreError("invalid_time", "now must be a UTC instant with milliseconds");
    }
    const limit = options.limit ?? 20;
    // SQLite reads a negative limit as none.
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("limit is not a count");
    const terms = [...new Set(query.match(/[\p{L}\p{N}_]+/gu))];
    if (terms.length === 0) return [];
    const words = terms.reduce((sum, term) => sum + wordsIn(term), 0);
    const { length } = terms.join(" ");
    if (words > MAX_WORDS || length > MAX_LENGTH) throw new RangeError("the query is too long");
    const rows = this.#db
      .prepare(
        `SELECT r.body FROM claim_text
           JOIN records r ON r.seq = claim_text.rowid
          WHERE claim_text MATCH ?
            AND r.project = ? AND r.classification <= ? AND r.current = 1
            AND r.body ->> '$.status' = 'approved'
            AND (r.body ->> '$.expiresAt' IS NULL OR r.body ->> '$.expiresAt' > ?)
          ORDER BY bm25(claim_text), r.digest
          LIMIT ?`,
      )
      .all(
        terms.map((term) => `"${spaced(term)}"`).join(" "),
        options.project,
        CLASSIFICATIONS.indexOf(options.maxClassification),
        options.now,
        limit,
      );
    return this.#parse(rows) as Claim[];
  }

  /** Every logical row in a fixed order. Two builds are equivalent when these are equal. */
  logicalDump(): string {
    const records = this.#db
      .prepare(
        "SELECT digest, schema, id, project, classification, current, body FROM records ORDER BY seq",
      )
      .all();
    const text = this.#db
      .prepare("SELECT rowid AS seq, statement FROM claim_text ORDER BY rowid")
      .all();
    return JSON.stringify({ records, text });
  }
}
