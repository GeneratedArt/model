import { DatabaseSync } from "node:sqlite";
import { closed, digestOf, int, oneOf, SHA256, str } from "@generatedart/security-policy";
import type { Expectation } from "./identity.ts";
import type { Outcome } from "./parsers.ts";
import type { Redacted } from "./redact.ts";
import { Reject, type RejectReason } from "./reject.ts";
import { parseStrictJson } from "./strict-json.ts";

export interface Observation {
  schema: "generatedart.ci-observation/v1";
  repository: string;
  testedSha: string;
  workflowPath: string;
  runId: number;
  attempt: number;
  job: string;
  artifactDigest: string;
  patchDigest: string;
  oracleDigest: string;
  assertionId: string;
  assertionName: Redacted;
  outcome: Outcome;
}

const observationShape = closed({
  schema: oneOf("generatedart.ci-observation/v1"),
  repository: str(),
  testedSha: str(/^[0-9a-f]{40}$/),
  workflowPath: str(),
  runId: int(1),
  attempt: int(1),
  job: str(),
  artifactDigest: str(SHA256),
  patchDigest: str(SHA256),
  oracleDigest: str(SHA256),
  assertionId: str(SHA256),
  assertionName: str(),
  outcome: oneOf("pass", "fail", "skip", "incomplete", "advisory"),
});

/** One transaction holds the observations and the checkpoint, or neither. */
export class ReceiptStore {
  readonly #db: DatabaseSync;
  /** Test hook: runs inside the transaction, after rows and before the checkpoint. */
  beforeCheckpoint: (() => void) | undefined;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS observations (
        run_key TEXT NOT NULL, assertion_id TEXT NOT NULL, outcome TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (run_key, assertion_id)) STRICT;
      CREATE TABLE IF NOT EXISTS checkpoints (run_key TEXT PRIMARY KEY, artifact_digest TEXT NOT NULL, content_digest TEXT NOT NULL, rows INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS quarantine (run_key TEXT NOT NULL, reason TEXT NOT NULL, artifact_digest TEXT NOT NULL, PRIMARY KEY (run_key, reason, artifact_digest)) STRICT;
    `);
  }

  static runKey(e: Expectation): string {
    return digestOf([e.repositoryId, e.workflowPath, e.runId, e.attempt, e.job, e.artifactName]);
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
        if (prior.artifact_digest !== artifactDigest || prior.content_digest !== content)
          throw new Reject("CONFLICT");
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
   * Records a rejection. When accepted evidence for the same attempt is now
   * contradicted, that evidence stops being usable as well.
   */
  quarantine(runKey: string, reason: RejectReason, artifactDigest: string): void {
    this.#db
      .prepare("INSERT OR IGNORE INTO quarantine VALUES (?, ?, ?)")
      .run(runKey, reason, artifactDigest);
  }

  isDisputed(runKey: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM quarantine WHERE run_key = ? AND reason = 'CONFLICT'")
        .get(runKey) !== undefined
    );
  }

  /** Null when there is no checkpoint, or when the evidence is disputed. */
  observations(runKey: string): Observation[] | null {
    const checkpoint = this.#db
      .prepare("SELECT rows FROM checkpoints WHERE run_key = ?")
      .get(runKey) as { rows: number } | undefined;
    if (!checkpoint || this.isDisputed(runKey)) return null;
    const rows = this.#db
      .prepare("SELECT body FROM observations WHERE run_key = ? ORDER BY assertion_id")
      .all(runKey) as { body: string }[];
    return rows.length === checkpoint.rows
      ? rows.map((r) => JSON.parse(r.body) as Observation)
      : null;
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
  return text
    .slice(0, -1)
    .split("\n")
    .map((line, i) => {
      const value = parseStrictJson(line);
      const problem = observationShape(value, `line ${i + 1}`);
      if (problem) throw new Reject("SCHEMA", problem);
      return value as Observation;
    });
}
