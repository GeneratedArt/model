import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { sealRecord, sha256, structuredDigest, type SourceRef } from "@generatedart/contracts";
import { openPrivateDatabase } from "@generatedart/evidence-store";
import type { Listing, ObservedFile } from "@generatedart/research-inventory";
import type { DriveFile, Extract, FileKind } from "./provider.ts";
import { permits, type RightsPort } from "./rights.ts";
import { sectionText, split } from "./split.ts";

/** Whether the file is in the approved tree. */
export type Presence = "present" | "suspended" | "tombstoned";
/** What happened to its content. Only `indexed` holds any. */
export type ContentState =
  "none" | "indexed" | "withheld" | "revoked" | "unreadable" | "oversized" | "alias" | "rejected";

export interface FileRow {
  readonly fileId: string;
  readonly title: string;
  readonly kind: FileKind;
  readonly parentId: string | null;
  readonly modifiedAt: string;
  readonly revision: string;
  readonly target: string | null;
  readonly generation: number;
  readonly presence: Presence;
  readonly content: ContentState;
  readonly reason: string;
  readonly indexedRevision: string | null;
  readonly contentDigest: string | null;
}

export interface Hit {
  /** Resolve with `read`. A handle stops working the moment its source is withdrawn. */
  readonly handle: string;
  readonly fileId: string;
  readonly revision: string;
  readonly tab: string | null;
  readonly range: string | null;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly score: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS files (
  fileId TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, parentId TEXT,
  modifiedAt TEXT NOT NULL, revision TEXT NOT NULL, target TEXT, generation INTEGER NOT NULL,
  presence TEXT NOT NULL, content TEXT NOT NULL, reason TEXT NOT NULL,
  indexedRevision TEXT, contentDigest TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS files_parent ON files(parentId);
CREATE TABLE IF NOT EXISTS queue (
  folderId TEXT NOT NULL, pageToken TEXT NOT NULL, PRIMARY KEY (folderId, pageToken)
) STRICT;
CREATE TABLE IF NOT EXISTS revocations (
  fileId TEXT PRIMARY KEY, reason TEXT NOT NULL, at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS versions (
  digest TEXT NOT NULL, fileId TEXT NOT NULL, PRIMARY KEY (digest, fileId)
) STRICT;
CREATE TABLE IF NOT EXISTS passages (
  id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, text TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS placements (
  fileId TEXT NOT NULL REFERENCES files(fileId), ord INTEGER NOT NULL,
  passage INTEGER NOT NULL REFERENCES passages(id), tab TEXT, range TEXT,
  start INTEGER NOT NULL, "end" INTEGER NOT NULL, PRIMARY KEY (fileId, ord)
) STRICT;
CREATE INDEX IF NOT EXISTS placements_passage ON placements(passage);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(text, tokenize = 'unicode61');
`;

/** Raise this with every change to the tables above. */
const FORMAT = 2;

/** What was withdrawn. Nothing else in the index is a record of its own: a sync finds it again. */
export interface Withdrawal {
  readonly fileId: string;
  readonly reason: string;
  readonly at: string;
  /** Digests of every version that was indexed, to recognise copies. */
  readonly versions: readonly string[];
}

const DESCENDANTS = `
WITH RECURSIVE tree(id) AS (
  SELECT fileId FROM files WHERE presence <> 'tombstoned'
    AND fileId = (SELECT value FROM meta WHERE key = 'root')
  UNION SELECT f.fileId FROM files f JOIN tree t ON f.parentId = t.id
  WHERE f.presence <> 'tombstoned'
)`;

/**
 * Private local index. One writer. The caller supplies a path outside every Git work tree.
 * Deleted text is overwritten in the database file, and no write-ahead log is kept.
 */
export class DriveIndex {
  readonly #db: DatabaseSync;
  readonly #clock: () => Date;

  /** `clock` is for tests. An answer is never judged at a time earlier than it gives. */
  constructor(location: string, clock: () => Date = () => new Date()) {
    this.#clock = clock;
    this.#db = openPrivateDatabase(location);
    this.#db.exec(
      "PRAGMA journal_mode = TRUNCATE; PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON;",
    );
    try {
      this.#upgrade();
    } catch (error) {
      this.#db.close();
      throw error;
    }
    this.#db.exec("INSERT INTO search(search, rank) VALUES ('secure-delete', 1)");
  }

  close(): void {
    this.#db.close();
  }

  /**
   * Empties a file of an older format and keeps what a sync cannot find again: the withdrawals and
   * the approved folder. The text goes, because its revision may be unknown.
   */
  #upgrade(): void {
    const format = Number(this.#all("PRAGMA user_version")[0]?.["user_version"]);
    const objects = () =>
      this.#all("SELECT name, sql FROM sqlite_master WHERE type = 'table'").map((t) => ({
        name: String(t["name"]),
        virtual: /^create virtual/i.test(String(t["sql"])),
      }));
    const old = objects();
    if (old.length === 0 || format === FORMAT) {
      this.#db.exec(SCHEMA);
      this.#db.exec(`PRAGMA user_version = ${FORMAT};`);
      return;
    }
    const has = (table: string, column: string): boolean =>
      this.#all("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column).length > 0;
    if (
      format > FORMAT ||
      !["fileId", "reason", "at"].every((c) => has("revocations", c)) ||
      !has("meta", "value")
    ) {
      throw new Error("index has an unknown format: its withdrawals cannot be read, so keep it");
    }
    const kept = this.#all("SELECT fileId, reason, at FROM revocations ORDER BY rowid");
    const digests = [
      ["versions", "digest"],
      ["revocations", "contentDigest"],
      ["files", "contentDigest"],
    ].flatMap(([table = "", column = ""]) =>
      has(table, column)
        ? this.#all(`SELECT fileId, ${column} AS digest FROM ${table} WHERE ${column} IS NOT NULL`)
        : [],
    );
    const root = this.meta("root");
    this.#db.exec("PRAGMA foreign_keys = OFF");
    this.transaction(() => {
      // Dropping a virtual table also drops the tables behind it.
      for (const t of old.filter((o) => o.virtual)) this.#db.exec(`DROP TABLE "${t.name}"`);
      for (const t of objects()) this.#db.exec(`DROP TABLE "${t.name}"`);
      this.#db.exec(SCHEMA);
      const insert = "INSERT OR IGNORE INTO";
      for (const r of kept) {
        const [fileId, reason, at] = [r["fileId"], r["reason"], r["at"]].map(String);
        this.#run(`${insert} revocations VALUES (?, ?, ?)`, fileId ?? "", reason ?? "", at ?? "");
      }
      for (const v of digests) {
        this.#run(`${insert} versions VALUES (?, ?)`, String(v["digest"]), String(v["fileId"]));
      }
      this.setMeta("root", root);
      this.#db.exec(`PRAGMA user_version = ${FORMAT};`);
    });
    this.#db.exec("PRAGMA foreign_keys = ON");
  }

  transaction<T>(body: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = body();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...values).changes);
  }
  #all(sql: string, ...values: SQLInputValue[]): Record<string, unknown>[] {
    return this.#db.prepare(sql).all(...values);
  }

  meta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row ? String(row["value"]) : null;
  }
  setMeta(key: string, value: string | null): void {
    if (value === null) this.#run("DELETE FROM meta WHERE key = ?", key);
    else this.#run("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
  }

  enqueue(folderId: string, pageToken: string | null): void {
    this.#run("INSERT OR IGNORE INTO queue VALUES (?, ?)", folderId, pageToken ?? "");
  }
  nextPage(): { folderId: string; pageToken: string | null } | null {
    const row = this.#db.prepare("SELECT * FROM queue ORDER BY rowid LIMIT 1").get();
    if (row === undefined) return null;
    const token = String(row["pageToken"]);
    return { folderId: String(row["folderId"]), pageToken: token === "" ? null : token };
  }
  dequeue(folderId: string, pageToken: string | null): void {
    this.#run("DELETE FROM queue WHERE folderId = ? AND pageToken = ?", folderId, pageToken ?? "");
  }
  pendingPages(): number {
    return Number(this.#all("SELECT count(*) AS n FROM queue")[0]?.["n"]);
  }
  clearQueue(): void {
    this.#run("DELETE FROM queue");
  }

  file(fileId: string): FileRow | null {
    const row = this.#db.prepare("SELECT * FROM files WHERE fileId = ?").get(fileId);
    return (row as unknown as FileRow | undefined) ?? null;
  }
  files(): FileRow[] {
    return this.#all("SELECT * FROM files ORDER BY fileId") as unknown as FileRow[];
  }

  /** Records metadata. Content state survives, because a rename is not a new document. */
  observe(f: DriveFile, parentId: string | null, generation: number): void {
    this.#run(
      `INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'present', 'none', 'observed', NULL, NULL)
       ON CONFLICT(fileId) DO UPDATE SET title = excluded.title, kind = excluded.kind,
         parentId = excluded.parentId, modifiedAt = excluded.modifiedAt,
         revision = excluded.revision, target = excluded.target,
         generation = excluded.generation, presence = 'present'`,
      f.fileId,
      f.title,
      f.kind,
      parentId,
      f.modifiedAt,
      f.revision,
      f.shortcutTarget,
      generation,
    );
  }

  /** `checked` names the revision a refusal is about, so it is not downloaded again. */
  setContent(
    fileId: string,
    content: Exclude<ContentState, "indexed">,
    reason: string,
    checked: string | null = null,
  ): void {
    this.#purge(fileId);
    this.#run(
      "UPDATE files SET content = ?, reason = ?, indexedRevision = ? WHERE fileId = ?",
      content,
      reason,
      checked,
      fileId,
    );
  }

  /** Stops serving a file whose state can no longer be confirmed. Nothing is deleted. */
  suspend(fileId: string, reason: string): boolean {
    return (
      this.#run(
        `UPDATE files SET presence = 'suspended', reason = ?
         WHERE fileId = ? AND presence = 'present'`,
        reason,
        fileId,
      ) > 0
    );
  }

  /** Removes content and title. The ID and the reason stay as the marker. */
  tombstone(fileId: string, reason: string): boolean {
    const row = this.file(fileId);
    if (row === null || row.presence === "tombstoned") return false;
    this.#purge(fileId);
    this.#run(
      `UPDATE files SET presence = 'tombstoned', content = 'none', reason = ?, title = '',
       parentId = NULL, target = NULL WHERE fileId = ?`,
      reason,
      fileId,
    );
    return true;
  }

  #purge(fileId: string): void {
    this.#run("DELETE FROM placements WHERE fileId = ?", fileId);
    this.#run(
      "UPDATE files SET indexedRevision = NULL, contentDigest = NULL WHERE fileId = ?",
      fileId,
    );
    this.#collect();
  }

  /** Text no source refers to any more leaves both tables. */
  #collect(): number {
    const orphans = "SELECT id FROM passages WHERE id NOT IN (SELECT passage FROM placements)";
    this.#run(`DELETE FROM search WHERE rowid IN (${orphans})`);
    return this.#run(`DELETE FROM passages WHERE id IN (${orphans})`);
  }

  /** Present files no longer connected to the root, such as the contents of a moved folder. */
  unreachable(): string[] {
    return this.#all(
      `${DESCENDANTS} SELECT fileId FROM files
       WHERE presence <> 'tombstoned' AND fileId NOT IN (SELECT id FROM tree) ORDER BY fileId`,
    ).map((r) => String(r["fileId"]));
  }

  /** Same text means the same passage, so an edit only adds and removes what changed. */
  store(
    fileId: string,
    extract: Extract,
  ): { digest: string; added: number; removed: number; total: number } {
    const digest = extractDigest(extract);
    const pieces = extract.sections.flatMap(split);
    this.#run("DELETE FROM placements WHERE fileId = ?", fileId);
    const find = this.#db.prepare("SELECT id FROM passages WHERE digest = ?");
    const add = this.#db.prepare("INSERT INTO passages(digest, text) VALUES (?, ?) RETURNING id");
    const place = this.#db.prepare("INSERT INTO placements VALUES (?, ?, ?, ?, ?, ?, ?)");
    const index = this.#db.prepare("INSERT INTO search(rowid, text) VALUES (?, ?)");
    let added = 0;
    for (const [ord, p] of pieces.entries()) {
      let id = find.get(p.digest)?.["id"] as number | undefined;
      if (id === undefined) {
        id = Number(add.get(p.digest, p.text)?.["id"]);
        index.run(id, p.text);
        added += 1;
      }
      place.run(fileId, ord, id, p.tab, p.range, p.start, p.end);
    }
    const removed = this.#collect();
    this.#run(
      `UPDATE files SET content = 'indexed', reason = 'eligible', indexedRevision = ?,
       contentDigest = ? WHERE fileId = ?`,
      extract.revision,
      digest,
      fileId,
    );
    // Survives edits and purges, so a later revocation still finds copies of every version.
    if (pieces.length > 0)
      this.#run("INSERT OR IGNORE INTO versions VALUES (?, ?)", digest, fileId);
    return { digest, added, removed, total: pieces.length };
  }

  /** Reads committed rows back and compares them with the extract they came from. */
  readback(fileId: string, extract: Extract): boolean {
    const rows = this.#all(
      `SELECT p.digest, p.text, s.text AS indexed, l.start, l."end", l.tab, l.range
       FROM placements l JOIN passages p ON p.id = l.passage LEFT JOIN search s ON s.rowid = p.id
       WHERE l.fileId = ? ORDER BY l.ord`,
      fileId,
    );
    const pieces = extract.sections.flatMap(split);
    return (
      this.file(fileId)?.contentDigest === extractDigest(extract) &&
      rows.length === pieces.length &&
      rows.every((r, i) => {
        const p = pieces[i];
        return (
          p !== undefined &&
          sha256(String(r["text"])) === p.digest &&
          r["indexed"] === p.text &&
          r["digest"] === p.digest &&
          r["start"] === p.start &&
          r["end"] === p.end &&
          r["tab"] === p.tab &&
          r["range"] === p.range
        );
      })
    );
  }

  /**
   * Withdraws a file for good. Content goes now, without waiting for a sync. Later syncs refuse
   * the file and any byte-identical copy of a version of it that was ever indexed.
   */
  revoke(fileId: string, reason: string, at: string): void {
    this.transaction(() => {
      this.#run("INSERT OR IGNORE INTO revocations VALUES (?, ?, ?)", fileId, reason, at);
      for (const f of this.files()) {
        const copy = f.contentDigest !== null && this.isRevoked(f.fileId, f.contentDigest);
        if (f.fileId === fileId || copy) {
          this.setContent(f.fileId, "revoked", "revoked", f.indexedRevision);
        }
      }
    });
  }

  /** Keep this list outside the index. A new index does not know what an old one withdrew. */
  withdrawals(): Withdrawal[] {
    return this.#all("SELECT fileId, reason, at FROM revocations ORDER BY fileId").map((r) => ({
      fileId: String(r["fileId"]),
      reason: String(r["reason"]),
      at: String(r["at"]),
      versions: this.#all(
        "SELECT digest FROM versions WHERE fileId = ? ORDER BY digest",
        String(r["fileId"]),
      ).map((v) => String(v["digest"])),
    }));
  }
  /** Withdraws everything in the list, copies included. Repeating it changes nothing. */
  restoreWithdrawals(list: readonly Withdrawal[]): void {
    for (const w of list) {
      for (const digest of w.versions) {
        this.#run("INSERT OR IGNORE INTO versions VALUES (?, ?)", digest, w.fileId);
      }
      this.revoke(w.fileId, w.reason, w.at);
    }
  }

  isRevoked(fileId: string, digest: string | null = null): boolean {
    return (
      this.#all(
        `SELECT 1 FROM revocations WHERE fileId = ?
           OR fileId IN (SELECT fileId FROM versions WHERE digest = ?)`,
        fileId,
        digest,
      ).length > 0
    );
  }

  /** Rights are asked again here, so a withdrawn grant takes effect before the next answer. */
  #allowed(rights: RightsPort, purpose: string, asked: string, fileId?: string): string[] {
    // An old time from the caller must not bring back a grant that has lapsed since.
    const now = this.#clock().toISOString();
    const at = Date.parse(asked) > Date.parse(now) ? asked : now;
    return this.#all(
      // Text of an older revision waits until the new one was read, however long that takes.
      `SELECT fileId, contentDigest, indexedRevision FROM files WHERE presence = 'present'
         AND content = 'indexed' AND indexedRevision = revision
         ${fileId === undefined ? "" : "AND fileId = ?"} ORDER BY fileId`,
      ...(fileId === undefined ? [] : [fileId]),
    )
      .filter((r) => {
        const id = String(r["fileId"]);
        const revision = String(r["indexedRevision"]);
        return (
          !this.isRevoked(id, String(r["contentDigest"])) &&
          permits(rights, id, "index", at, revision) &&
          permits(rights, id, purpose, at, revision)
        );
      })
      .map((r) => String(r["fileId"]));
  }

  /**
   * The eligible set is fixed before matching, and word statistics come from that set alone.
   * SQLite's own ranking counts every stored passage, so scores would hint at withheld text.
   */
  search(
    query: string,
    options: { rights: RightsPort; purpose: string; at: string; limit?: number },
  ): Hit[] {
    const terms = query.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
    const allowed = this.#allowed(options.rights, options.purpose, options.at);
    if (terms.length === 0 || allowed.length === 0) return [];
    const ids = JSON.stringify(allowed);
    // Identical text in several files is one hit, credited to the first eligible file.
    const rows = this.#all(
      `SELECT min(l.fileId || ' ' || printf('%09d', l.ord)) AS first, l.fileId, l.ord, l.tab,
              l.range, l.start, l."end", p.text, f.indexedRevision
       FROM search s JOIN passages p ON p.id = s.rowid JOIN placements l ON l.passage = p.id
       JOIN files f ON f.fileId = l.fileId
       WHERE search MATCH ? AND l.fileId IN (SELECT value FROM json_each(?))
       GROUP BY p.id ORDER BY first`,
      terms.map((t) => `"${t}"`).join(" OR "),
      ids,
    );
    const size = this.#all(
      `SELECT count(*) AS n, avg(length(text)) AS mean FROM passages WHERE id IN
         (SELECT passage FROM placements WHERE fileId IN (SELECT value FROM json_each(?)))`,
      ids,
    )[0];
    const scores = bm25(
      [...new Set(terms.map(fold))],
      rows.map((r) => String(r["text"])),
      Number(size?.["n"]),
      Number(size?.["mean"]),
    );
    return rows
      .map((row, i) => hitOf(row, scores[i] ?? 0))
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit ?? 10);
  }

  /** Enumerate bounded, currently authorized placements for a local derived index. */
  passages(options: { rights: RightsPort; purpose: string; at: string }): Hit[] {
    const ids = this.#allowed(options.rights, options.purpose, options.at);
    const rows = this.#all(
      `SELECT l.fileId, l.ord, l.tab, l.range, l.start, l."end", p.text, f.indexedRevision
       FROM placements l JOIN passages p ON p.id = l.passage JOIN files f ON f.fileId = l.fileId
       WHERE l.fileId IN (SELECT value FROM json_each(?))
       ORDER BY l.fileId, l.ord LIMIT 4097`,
      JSON.stringify(ids),
    );
    if (rows.length > 4096) throw new Error("derived_index_passage_limit");
    return rows.map((row) => hitOf(row));
  }

  /** The text behind a handle, or null when it changed, moved out or lost permission. */
  read(
    handle: string,
    options: {
      rights: RightsPort;
      purpose: string;
      at: string;
      binding?: { fileId: string; revision: string };
    },
  ): string | null {
    const allowed = this.#allowed(
      options.rights,
      options.purpose,
      options.at,
      options.binding?.fileId,
    );
    if (allowed.length === 0) return null;
    const rows = this.#all(
      `SELECT l.fileId, l.ord, f.indexedRevision, p.text FROM placements l
       JOIN passages p ON p.id = l.passage JOIN files f ON f.fileId = l.fileId
       WHERE l.fileId IN (SELECT value FROM json_each(?))`,
      JSON.stringify(allowed),
    );
    const row = rows.find(
      (r) =>
        handleOf(r) === handle &&
        (options.binding === undefined ||
          (r["fileId"] === options.binding.fileId &&
            r["indexedRevision"] === options.binding.revision)),
    );
    return row === undefined ? null : String(row["text"]);
  }

  /** A sealed reference to one hit. It holds a document ID, so it stays in private storage. */
  cite(
    hit: Hit,
    record: {
      project: string;
      provider: "drive" | "synthetic";
      policyVersion: string;
      createdAt: string;
      producer: string;
    },
  ): SourceRef {
    return sealRecord<"SourceRef">({
      schema: "SourceRef",
      schemaVersion: 1,
      id: `src_${hit.handle}`,
      project: record.project,
      classification: "private",
      policyVersion: record.policyVersion,
      createdAt: record.createdAt,
      provenance: {
        producer: record.producer,
        method: "imported",
        evidenceClass: record.provider === "synthetic" ? "synthetic" : "observed",
        derivedFrom: [],
      },
      origin: {
        kind: "document",
        provider: record.provider,
        documentId: hit.fileId,
        revision: hit.revision,
        locator: { tab: hit.tab, range: hit.range, startOffset: hit.start, endOffset: hit.end },
      },
      content: {
        digest: sha256(hit.text),
        byteLength: Buffer.byteLength(hit.text),
        mediaType: "text/plain",
      },
    });
  }

  /** Input for `research/inventory`. It names files, so it stays in private storage. */
  listing(observedAt: string): Listing {
    const rows = new Map(this.files().map((f) => [f.fileId, f]));
    const root = this.meta("root") ?? "";
    const ancestry = (f: FileRow): string[] => {
      const out: string[] = [];
      for (let p = f.parentId; p !== null && !out.includes(p); p = rows.get(p)?.parentId ?? null) {
        out.unshift(p);
      }
      return out;
    };
    const kind = (k: FileKind): ObservedFile["kind"] =>
      k === "shortcut" || k === "pdf" ? "other" : k;
    const some = [...rows.values()].filter((f) => f.presence !== "tombstoned" && f.fileId !== root);
    return {
      rootId: root,
      observedAt,
      complete: this.meta("complete") === "yes",
      files: some.map((f) => ({
        fileId: f.fileId,
        title: f.title,
        kind: kind(f.kind),
        ancestry: ancestry(f),
        modifiedAt: f.modifiedAt,
        revision: f.revision,
        digest: f.contentDigest,
      })),
      inaccessible: some
        .filter((f) => f.presence === "suspended" || f.content === "unreadable")
        .map((f) => ({ fileId: f.fileId, reason: "access_denied" })),
    };
  }

  /** Digest of everything a query can see. Equal digests mean equal answers. */
  stateDigest(): string {
    return structuredDigest("drive-index/1", [
      this.#all(
        `SELECT fileId, parentId, presence, content, indexedRevision, contentDigest
         FROM files ORDER BY fileId`,
      ).map((r) => ({ ...r })),
      this.#all(
        `SELECT l.fileId, l.ord, p.digest, l.tab, l.range, l.start, l."end"
         FROM placements l JOIN passages p ON p.id = l.passage ORDER BY l.fileId, l.ord`,
      ).map((r) => ({ ...r })),
    ]);
  }
}

const fold = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** `texts` are the matches among `total` passages with `mean` characters each. */
function bm25(terms: readonly string[], texts: string[], total: number, mean: number): number[] {
  const counts = texts.map((text) => {
    const words = fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
    return terms.map((t) => words.filter((w) => w === t).length);
  });
  const found = terms.map((_, i) => counts.filter((c) => (c[i] ?? 0) > 0).length);
  return counts.map((c, k) => {
    const length = 0.25 + (0.75 * (texts[k]?.length ?? 0)) / mean;
    return c.reduce((sum, n, i) => {
      const df = found[i] ?? 0;
      return sum + (Math.log(1 + (total - df + 0.5) / (df + 0.5)) * n * 2.2) / (n + 1.2 * length);
    }, 0);
  });
}

const handleOf = (r: Record<string, unknown>): string =>
  sha256([r["fileId"], r["indexedRevision"], r["ord"]].join("\n")).slice(7, 39);

function hitOf(row: Record<string, unknown>, score = 0): Hit {
  return {
    handle: handleOf(row),
    fileId: String(row["fileId"]),
    revision: String(row["indexedRevision"]),
    tab: row["tab"] as string | null,
    range: row["range"] as string | null,
    start: Number(row["start"]),
    end: Number(row["end"]),
    text: String(row["text"]),
    score,
  };
}

/** Covers tabs and exact text. The revision is left out so copies can be recognised. */
export const extractDigest = (extract: Extract): string =>
  structuredDigest(
    "drive-extract/1",
    extract.sections.map((s) => [s.tab, sha256(sectionText(s))]),
  );
