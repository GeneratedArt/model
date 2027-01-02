import { openPrivateDatabase } from "../../../packages/evidence-store/src/index.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import type { CycleCheckpoint } from "./cycle.ts";

/** The private host ledger reserves each owner grant and recovery checkpoint once. */
export class CycleLedger {
  readonly #db: ReturnType<typeof openPrivateDatabase>;

  constructor(path: string) {
    this.#db = openPrivateDatabase(path);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS cycles (
        grant TEXT PRIMARY KEY, recovery TEXT UNIQUE, checkpoint TEXT, body TEXT
      ) STRICT;
    `);
  }

  close(): void {
    this.#db.close();
  }

  activate(grant: string, recovery: string | null): boolean {
    const changed = this.#db
      .prepare(
        `
      INSERT OR IGNORE INTO cycles (grant, recovery)
      SELECT ?1, ?2 WHERE ?2 IS NULL OR EXISTS (
        SELECT 1 FROM cycles WHERE checkpoint = ?2
        AND json_extract(body, '$.stopped') IS NOT NULL AND json_extract(body, '$.inFlight') = 0
      )
    `,
      )
      .run(grant, recovery).changes;
    return Number(changed) === 1;
  }

  persist(checkpoint: CycleCheckpoint): void {
    const { digest, ...body } = checkpoint;
    if (digest !== structuredDigest("learning-cycle-checkpoint/v1", body))
      throw new Error("invalid recovery checkpoint");
    const changed = this.#db
      .prepare(
        `
      UPDATE cycles SET checkpoint = ?1, body = ?2
      WHERE grant = ?3 AND NOT EXISTS (
        SELECT 1 FROM cycles child WHERE child.recovery = cycles.checkpoint
      )
      AND (body IS NULL OR (
        json_extract(body, '$.attempts') <= ?4 AND (
          json_extract(body, '$.stopped') IS NULL OR (
            json_extract(body, '$.stopped') = ?5 AND json_extract(body, '$.inFlight') >= ?6
          )
        )
      ))
    `,
      )
      .run(
        digest,
        JSON.stringify(checkpoint),
        checkpoint.grant,
        checkpoint.attempts,
        checkpoint.stopped,
        checkpoint.inFlight,
      ).changes;
    if (Number(changed) !== 1) throw new Error("checkpoint is stale or cycle is unavailable");
  }

  latest(grant: string): CycleCheckpoint | null {
    const found = this.#db
      .prepare("SELECT body, checkpoint FROM cycles WHERE grant = ?")
      .get(grant);
    if (typeof found?.["body"] !== "string") return null;
    const checkpoint = JSON.parse(found["body"]) as CycleCheckpoint;
    const { digest, ...body } = checkpoint;
    if (
      digest !== found["checkpoint"] ||
      digest !== structuredDigest("learning-cycle-checkpoint/v1", body)
    )
      throw new Error("damaged recovery checkpoint");
    return checkpoint;
  }
}
