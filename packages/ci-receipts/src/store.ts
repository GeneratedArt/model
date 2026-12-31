import { DatabaseSync } from "node:sqlite";
import { closed, digestOf, int, oneOf, SHA256, str } from "@generatedart/security-policy";
import type { Expectation } from "./identity.ts";
import type { Outcome } from "./parsers.ts";
import type { Redacted } from "./redact.ts";
import { Reject, type RejectReason } from "./reject.ts";
import { parseStrictJson } from "./strict-json.ts";

export interface Observation {
  schema: "generatedart.ci-observation/v2";
  evidenceClass: "synthetic" | "observed";
  repository: string;
  testedSha: string;
  workflowPath: string;
  runId: number;
  attempt: number;
  job: string;
  jobId: number;
  artifactName: string;
  artifactDigest: string;
  patchDigest: string;
  oracleDigest: string;
  assertionId: string;
  assertionName: Redacted;
  outcome: Outcome;
}

const observationShape = closed({
  schema: oneOf("generatedart.ci-observation/v2"),
  evidenceClass: oneOf("synthetic", "observed"),
  repository: str(),
  testedSha: str(/^[0-9a-f]{40}$/),
  workflowPath: str(),
  runId: int(1),
  attempt: int(1),
  job: str(),
  jobId: int(1),
  artifactName: str(),
  artifactDigest: str(SHA256),
  patchDigest: str(SHA256),
  oracleDigest: str(SHA256),
  assertionId: str(SHA256),
  assertionName: str(),
  outcome: oneOf("pass", "fail", "skip", "incomplete", "advisory"),
});

const STORE_VERSION = 3;

/** One transaction holds the observations and the checkpoint, or neither. */
export class ReceiptStore {
  readonly #db: DatabaseSync;
  /** Test hook: runs inside the transaction, after rows and before the checkpoint. */
  beforeCheckpoint: (() => void) | undefined;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    const { user_version: version } = this.#db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const { n: tables } = this.#db.prepare("SELECT count(*) AS n FROM sqlite_schema").get() as {
      n: number;
    };
    if (version !== STORE_VERSION && tables > 0) {
      this.#db.close();
      throw new Error("the store was written by another version: collect the runs again");
    }
    this.#db.exec(`
      PRAGMA user_version = ${STORE_VERSION};
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS observations (
        run_key TEXT NOT NULL, assertion_id TEXT NOT NULL, outcome TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (run_key, assertion_id)) STRICT;
      CREATE TABLE IF NOT EXISTS checkpoints (run_key TEXT PRIMARY KEY, artifact_digest TEXT NOT NULL, content_digest TEXT NOT NULL, rows INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS quarantine (run_key TEXT NOT NULL, reason TEXT NOT NULL, artifact_digest TEXT NOT NULL, attributed INTEGER NOT NULL, PRIMARY KEY (run_key, reason, artifact_digest, attributed)) STRICT;
    `);
  }

  static runKey(e: Expectation): string {
    return digestOf([
      e.repositoryId,
      e.workflowPath,
      e.runId,
      e.attempt,
      e.job,
      e.jobId,
      e.artifactName,
    ]);
  }

  /** Returns "duplicate" for an exact redelivery. Any difference is a conflict. */
  commit(
    runKey: string,
    artifactDigest: string,
    rows: readonly Observation[],
  ): "recorded" | "duplicate" {
    const content = digestOf(rows);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.#db
        .prepare("SELECT artifact_digest, content_digest FROM checkpoints WHERE run_key = ?")
        .get(runKey) as { artifact_digest: string; content_digest: string } | undefined;
      if (prior) {
        if (prior.artifact_digest !== artifactDigest) throw new Reject("CONFLICT");
        // The same verified bytes read with other redaction markers or another
        // parser. The first reading stands, because the evidence did not change.
        if (prior.content_digest !== content) throw new Reject("CONTENT_DIFFERS");
        this.#db.exec("ROLLBACK");
        return "duplicate";
      }
      const insert = this.#db.prepare("INSERT INTO observations VALUES (?, ?, ?, ?)");
      for (const row of rows) {
        const problem = observationShape(row, "observation");
        if (problem) throw new Reject("SCHEMA", problem);
        insert.run(runKey, row.assertionId, row.outcome, JSON.stringify(row));
      }
      this.beforeCheckpoint?.();
      this.#db
        .prepare("INSERT INTO checkpoints VALUES (?, ?, ?, ?)")
        .run(runKey, artifactDigest, content, rows.length);
      this.#db.exec("COMMIT");
      return "recorded";
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Records a rejection. `attributed` means that the provider confirmed that the
   * artifact belongs to this run. Such an artifact with other bytes contradicts
   * accepted evidence, whatever the reason for refusing it.
   */
  quarantine(
    runKey: string,
    reason: RejectReason,
    artifactDigest: string,
    attributed: boolean,
  ): void {
    this.#db
      .prepare("INSERT OR IGNORE INTO quarantine VALUES (?, ?, ?, ?)")
      .run(runKey, reason, artifactDigest, attributed ? 1 : 0);
  }

  /** True when accepted evidence for this run came from other bytes. */
  contradicts(runKey: string, artifactDigest: string): boolean {
    const prior = this.#db
      .prepare("SELECT artifact_digest FROM checkpoints WHERE run_key = ?")
      .get(runKey) as { artifact_digest: string } | undefined;
    return prior !== undefined && prior.artifact_digest !== artifactDigest;
  }

  isDisputed(runKey: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM quarantine q LEFT JOIN checkpoints c ON c.run_key = q.run_key
           WHERE q.run_key = ? AND (q.reason = 'CONFLICT' OR (q.attributed = 1
             AND q.artifact_digest <> 'none' AND q.artifact_digest <> c.artifact_digest))`,
        )
        .get(runKey) !== undefined
    );
  }

  /** Null when there is no checkpoint, or when the evidence is disputed or altered. */
  observations(runKey: string): Observation[] | null {
    const checkpoint = this.#db
      .prepare("SELECT rows, content_digest FROM checkpoints WHERE run_key = ?")
      .get(runKey) as { rows: number; content_digest: string } | undefined;
    if (!checkpoint || this.isDisputed(runKey)) return null;
    const rows = this.#db
      .prepare("SELECT body FROM observations WHERE run_key = ? ORDER BY assertion_id")
      .all(runKey) as { body: string }[];
    if (rows.length !== checkpoint.rows) return null;
    try {
      const parsed = rows.map((r) => JSON.parse(r.body) as Observation);
      return digestOf(parsed) === checkpoint.content_digest ? parsed : null;
    } catch {
      return null;
    }
  }

  counts(): { observations: number; checkpoints: number; quarantine: number } {
    const n = (t: string) =>
      (this.#db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
    return {
      observations: n("observations"),
      checkpoints: n("checkpoints"),
      quarantine: n("quarantine"),
    };
  }

  dump(): string {
    return JSON.stringify(
      ["observations", "checkpoints", "quarantine"].map((t) =>
        this.#db.prepare(`SELECT * FROM ${t}`).all(),
      ),
    );
  }

  close(): void {
    this.#db.close();
  }
}

export const toJsonl = (rows: readonly Observation[]): string =>
  rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** All or nothing. A last line without a newline means the file was cut. */
export function fromJsonl(text: string): Observation[] {
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new Reject("SCHEMA", "truncated last line");
  const ids = new Set<string>();
  return text
    .slice(0, -1)
    .split("\n")
    .map((line, i) => {
      const value = parseStrictJson(line);
      const problem = observationShape(value, `line ${i + 1}`);
      if (problem) throw new Reject("SCHEMA", problem);
      const row = value as Observation;
      const id = digestOf([
        row.repository,
        row.runId,
        row.attempt,
        row.job,
        row.artifactName,
        row.assertionId,
      ]);
      if (ids.has(id)) throw new Reject("DUPLICATE_ASSERTION");
      ids.add(id);
      return row;
    });
}
