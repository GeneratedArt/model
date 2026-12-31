import type { DatabaseSync } from "node:sqlite";
import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import { openPrivateDatabase } from "@generatedart/evidence-store";
import { ConnectorError, type ErrorCode } from "../../core/contracts/index.ts";
import { planDigest, planRef, type Plan, type PlanStatus } from "./model.ts";
import { parsePlan } from "./schemas.ts";

/** What happened to a plan, in order. Events are never changed or removed. */
export type JournalEvent = { readonly at: number } & (
  | { readonly kind: "status"; readonly status: PlanStatus; readonly reason: string | null }
  | { readonly kind: "approval"; readonly approvalRef: string }
  /** Stored before a request leaves. Without a later event the outcome is unknown. */
  | {
      readonly kind: "intent";
      readonly step: string;
      readonly before: Sha256 | null;
      readonly operationVersion?: number;
    }
  | {
      readonly kind: "result";
      readonly step: string;
      /** `refused` proves that the attempt changed nothing. */
      readonly result: "accepted" | "refused" | "uncertain";
      readonly code: ErrorCode | null;
    }
  | {
      readonly kind: "verified";
      readonly step: string;
      readonly after: Sha256 | null;
      /** Why the plan stops here although the effect is there. */
      readonly problem: string | null;
      readonly readManifest?: Sha256;
      readonly reads?: readonly {
        readonly operationId: string;
        readonly operationVersion: number;
      }[];
    }
  /** The activity log verified that the attempt could never have been sent. */
  | { readonly kind: "not_applied"; readonly step: string }
);
type WithoutTime<E> = E extends JournalEvent ? Omit<E, "at"> : never;
export type NewEvent = WithoutTime<JournalEvent>;

export interface StoredPlan {
  readonly ref: string;
  readonly plan: Plan;
  readonly status: PlanStatus;
  readonly events: readonly JournalEvent[];
  readonly revision: number;
}

/** Held by one executor at a time. An older fence can write nothing any more. */
export interface Lease {
  readonly ref: string;
  readonly fence: number;
}

const ENDED: readonly PlanStatus[] = ["succeeded", "failed"];
const SCHEMA_VERSION = 2;

export interface JournalLimits {
  readonly perPrincipal: number;
  readonly capacity: number;
  readonly tombstoneMs: number;
}

const DEFAULT_LIMITS: JournalLimits = {
  perPrincipal: 64,
  capacity: 4096,
  tombstoneMs: 7 * 86_400_000,
};

const fingerprint = ({
  createdAt: _created,
  expiresAt: _expires,
  digest: _digest,
  ...content
}: Plan) => structuredDigest("cloudflare-plan-request/v1", content);

const busy = (reason: string) => new ConnectorError("conflict", reason);

/**
 * Keeps plans, their events and the locks on resources, so that a restart forgets nothing.
 * A plan holds its resources until it ended. If it stopped in an unknown state, nobody else
 * can change them before that is cleared up.
 */
export class PlanJournal {
  readonly #db: DatabaseSync;
  readonly #limits: JournalLimits;

  /** `path` lies outside every Git work tree, or is `:memory:`. */
  constructor(path: string, limits: Partial<JournalLimits> = {}) {
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
    if (
      Object.values(this.#limits).some((value) => !Number.isSafeInteger(value) || value < 1) ||
      this.#limits.perPrincipal > this.#limits.capacity ||
      this.#limits.capacity > 100_000 ||
      this.#limits.tombstoneMs > 30 * 86_400_000
    )
      throw new RangeError("invalid journal limits");
    this.#db = openPrivateDatabase(path);
    this.#db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL");
    this.#transaction(() => {
      const version = this.#db.prepare("PRAGMA user_version").get()?.["user_version"];
      if (version === SCHEMA_VERSION) return;
      if (version !== 0 && version !== 1) throw new Error("the journal has another version");
      if (version === 0)
        this.#db.exec(`
        CREATE TABLE plans (ref TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL,
          body TEXT NOT NULL) STRICT;
        CREATE TABLE events (ref TEXT NOT NULL REFERENCES plans, seq INTEGER NOT NULL,
          body TEXT NOT NULL, PRIMARY KEY (ref, seq)) STRICT;
        CREATE TABLE locks (resource TEXT PRIMARY KEY, ref TEXT NOT NULL REFERENCES plans) STRICT;
        CREATE TABLE leases (ref TEXT PRIMARY KEY REFERENCES plans, fence INTEGER NOT NULL,
          until INTEGER NOT NULL) STRICT;
        CREATE TABLE fences (fence INTEGER PRIMARY KEY AUTOINCREMENT) STRICT;`);
      this.#db.exec(`
        ALTER TABLE plans ADD COLUMN owner TEXT;
        ALTER TABLE plans ADD COLUMN environment TEXT;
        ALTER TABLE plans ADD COLUMN request TEXT;
        ALTER TABLE plans ADD COLUMN expires TEXT;
        UPDATE plans SET owner = json_extract(body, '$.requestedBy'),
          environment = json_extract(body, '$.environment'), request = json_extract(body, '$.requestId'),
          expires = json_extract(body, '$.expiresAt');
        CREATE INDEX plans_owner ON plans (project, owner, environment, request);
        CREATE TABLE expired (ref TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, until INTEGER NOT NULL) STRICT;
        DELETE FROM fences;
        PRAGMA user_version = ${SCHEMA_VERSION};`);
    });
  }

  close(): void {
    this.#db.close();
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #append(ref: string, at: number, event: NewEvent): void {
    if (event.kind === "status") {
      const last = this.#db
        .prepare(
          `SELECT json_extract(body, '$.status') AS status,
        json_extract(body, '$.reason') AS reason FROM events WHERE ref = ?
        AND json_extract(body, '$.kind') = 'status' ORDER BY seq DESC LIMIT 1`,
        )
        .get(ref);
      if (last?.["status"] === event.status && last["reason"] === event.reason) return;
    }
    this.#db
      .prepare(
        `INSERT INTO events SELECT ?1, coalesce(max(seq), 0) + 1, ?2 FROM events WHERE ref = ?1`,
      )
      .run(ref, canonicalize({ ...event, at }));
    if (event.kind === "status") {
      this.#db.prepare("UPDATE plans SET status = ? WHERE ref = ?").run(event.status, ref);
    }
  }

  /** Stores a checked plan. The same plan twice is one plan. */
  save(plan: Plan, at: number): string {
    const body = canonicalize(plan);
    const checked = parsePlan(JSON.parse(body));
    const ref = planRef(checked.digest);
    const { projectKey, requestedBy, environment, requestId, expiresAt } = checked;
    if (!Number.isSafeInteger(at) || Date.parse(expiresAt) <= at)
      throw new ConnectorError("stale_state", "the plan already expired");
    return this.#transaction(() => {
      this.#prune(at);
      const owner = [projectKey, requestedBy, environment] as const;
      const key = this.#key(...owner, requestId);
      if (this.#db.prepare("SELECT 1 FROM expired WHERE key = ?").get(key) !== undefined)
        throw new ConnectorError("stale_state", "the request expired");
      const prior = this.#db
        .prepare(
          "SELECT ref, body, expires FROM plans WHERE project = ? AND owner = ? AND environment = ? AND request = ? LIMIT 2",
        )
        .all(...owner, requestId);
      if (prior.length > 0) {
        const [record] = prior;
        if (
          record === undefined ||
          prior.length !== 1 ||
          fingerprint(parsePlan(JSON.parse(String(record["body"])))) !== fingerprint(checked)
        )
          throw busy("the request already names a different plan");
        if (Date.parse(String(record["expires"])) <= at)
          throw new ConnectorError("stale_state", "the request expired");
        return String(record["ref"]);
      }
      const count = this.#db
        .prepare("SELECT count(*) AS n FROM plans WHERE project = ? AND owner = ?")
        .get(projectKey, requestedBy);
      const total = this.#db
        .prepare("SELECT (SELECT count(*) FROM plans) + (SELECT count(*) FROM expired) AS n")
        .get();
      if (
        Number(count?.["n"]) >= this.#limits.perPrincipal ||
        Number(total?.["n"]) >= this.#limits.capacity
      )
        throw busy("the plan journal is at capacity");
      this.#db
        .prepare(
          "INSERT INTO plans (ref, project, status, body, owner, environment, request, expires) VALUES (?, ?, 'proposed', ?, ?, ?, ?, ?)",
        )
        .run(ref, projectKey, body, requestedBy, environment, requestId, expiresAt);
      this.#append(ref, at, { kind: "status", status: "proposed", reason: null });
      this.#append(ref, at, { kind: "status", status: "validated", reason: null });
      return ref;
    });
  }

  #key(project: string, owner: string, environment: string, request: string): Sha256 {
    return structuredDigest("cloudflare-expired-plan-request/v1", [
      project,
      owner,
      environment,
      request,
    ]);
  }

  /** Trim only unattempted, unlocked drafts. All attempt and audit evidence stays intact. */
  prune(at: number): number {
    if (!Number.isSafeInteger(at)) throw new TypeError("invalid retention time");
    return this.#transaction(() => this.#prune(at));
  }

  #prune(at: number): number {
    this.#db.prepare("DELETE FROM expired WHERE until <= ?").run(at);
    const drafts = this.#db
      .prepare(
        `SELECT ref, project, owner, environment, request FROM plans
      WHERE status IN ('proposed', 'validated') AND expires <= ?
      AND NOT EXISTS (SELECT 1 FROM leases WHERE leases.ref = plans.ref)
      AND NOT EXISTS (SELECT 1 FROM locks WHERE locks.ref = plans.ref)
      AND NOT EXISTS (SELECT 1 FROM events WHERE events.ref = plans.ref
        AND json_extract(events.body, '$.kind') <> 'status')`,
      )
      .all(new Date(at).toISOString());
    for (const draft of drafts) {
      const { ref, project, owner, environment, request } = draft;
      this.#db
        .prepare("INSERT OR IGNORE INTO expired VALUES (?, ?, ?)")
        .run(
          String(ref),
          this.#key(String(project), String(owner), String(environment), String(request)),
          at + this.#limits.tombstoneMs,
        );
      this.#db.prepare("DELETE FROM events WHERE ref = ?").run(String(ref));
      this.#db.prepare("DELETE FROM plans WHERE ref = ?").run(String(ref));
    }
    return drafts.length;
  }

  /** Null for a plan that is unknown or belongs to another project, without saying which. */
  load(projectKey: string, ref: string): StoredPlan | null {
    const row = this.#db
      .prepare(
        `SELECT body, status, (SELECT count(*) FROM events WHERE events.ref = plans.ref) AS revision,
        (SELECT json_group_array(json(body)) FROM (SELECT body FROM events WHERE events.ref = plans.ref ORDER BY seq)) AS history
        FROM plans WHERE ref = ? AND project = ?`,
      )
      .get(ref, projectKey);
    if (row === undefined) return null;
    const plan = JSON.parse(String(row["body"])) as Plan;
    const { digest, ...rest } = plan;
    if (planDigest(rest) !== digest || planRef(digest) !== ref) {
      throw new ConnectorError("plan_mismatch", "the stored plan was changed");
    }
    const events = JSON.parse(String(row["history"])) as JournalEvent[];
    return {
      ref,
      plan,
      status: row["status"] as PlanStatus,
      events,
      revision: Number(row["revision"]),
    };
  }

  /**
   * Locks the resources for a plan, if its status still is the one the caller saw. `from` is
   * the plan that this one undoes. Its locks, and those of earlier attempts to undo it that
   * stopped, are taken over.
   */
  acquire(
    {
      ref,
      status,
      revision,
    }: Pick<StoredPlan, "ref" | "status"> & Partial<Pick<StoredPlan, "revision">>,
    resources: readonly string[],
    now: number,
    until: number,
    from: string | null = null,
  ): Lease {
    return this.#transaction(() => {
      const running = this.#db
        .prepare("SELECT 1 FROM leases WHERE (ref = ?1 OR ref IS ?3) AND until > ?2")
        .get(ref, now, from);
      if (running !== undefined) throw busy("the plan, or the one it undoes, is being executed");
      const current = this.#db
        .prepare(
          `SELECT status, (SELECT count(*) FROM events WHERE events.ref = plans.ref) AS revision
        FROM plans WHERE ref = ?`,
        )
        .get(ref);
      if (
        current?.["status"] !== status ||
        (revision !== undefined && current["revision"] !== revision)
      ) {
        throw busy("another executor had the plan in between");
      }
      for (const resource of resources) {
        const holder = this.#db
          .prepare(
            `SELECT 1 FROM locks JOIN plans USING (ref) WHERE resource = ?1 AND ref <> ?2
              AND ref IS NOT ?3 AND NOT (status = 'recovery_required'
                AND json_extract(body, '$.recovers') IS NOT NULL
                AND json_extract(body, '$.recovers') IS ?3)`,
          )
          .get(resource, ref, from);
        if (holder !== undefined) {
          throw busy("another plan holds one of the resources");
        }
        this.#db.prepare("INSERT OR REPLACE INTO locks VALUES (?, ?)").run(resource, ref);
      }
      const fence = Number(
        this.#db.prepare("INSERT INTO fences DEFAULT VALUES").run().lastInsertRowid,
      );
      this.#db.exec("DELETE FROM fences");
      this.#db.prepare("INSERT OR REPLACE INTO leases VALUES (?, ?, ?)").run(ref, fence, until);
      return { ref, fence };
    });
  }

  #requireLease({ ref, fence }: Lease, now: number): void {
    const row = this.#db.prepare("SELECT fence, until FROM leases WHERE ref = ?").get(ref);
    if (row?.["fence"] !== fence || Number(row["until"]) <= now) {
      throw busy("another executor took over");
    }
  }

  /** Stores an event, if the lease still holds. */
  append(lease: Lease, now: number, event: NewEvent): void {
    this.#transaction(() => {
      this.#requireLease(lease, now);
      this.#append(lease.ref, now, event);
    });
  }

  /**
   * Ends an execution. A plan that ended frees its resources, or hands them back to
   * `returnTo`, the stopped plan it was to undo. A stopped one keeps them.
   */
  finish(
    lease: Lease,
    now: number,
    status: PlanStatus,
    reason: string | null,
    returnTo: string | null = null,
  ): void {
    this.#transaction(() => {
      this.#requireLease(lease, now);
      this.#append(lease.ref, now, { kind: "status", status, reason });
      if (status === "succeeded") {
        const recovers = this.#db
          .prepare("SELECT json_extract(body, '$.recovers') AS ref FROM plans WHERE ref = ?")
          .get(lease.ref)?.["ref"];
        if (typeof recovers === "string") this.#settle(recovers, lease.ref, now);
      }
      this.#db.prepare("DELETE FROM leases WHERE ref = ?").run(lease.ref);
      if (returnTo !== null) this.#handOver(lease.ref, returnTo);
      else if (ENDED.includes(status)) this.#unlock(lease.ref);
    });
  }

  /**
   * Gives back a lease under which nothing was tried. If another executor took over in between,
   * the resources are its own by now, and nothing happens.
   */
  release(lease: Lease, returnTo: string | null = null): void {
    this.#transaction(() => {
      const { changes } = this.#db
        .prepare("DELETE FROM leases WHERE ref = ? AND fence = ?")
        .run(lease.ref, lease.fence);
      if (Number(changes) === 0) return;
      if (returnTo === null) this.#unlock(lease.ref);
      else this.#handOver(lease.ref, returnTo);
    });
  }

  #unlock(ref: string): void {
    this.#db.prepare("DELETE FROM locks WHERE ref = ?").run(ref);
  }

  #handOver(ref: string, to: string): void {
    this.#db.prepare("UPDATE locks SET ref = ? WHERE ref = ?").run(to, ref);
  }

  /**
   * Ends a plan, and earlier attempts to undo it, as undone by another one or by somebody else.
   * Whoever holds a lease for it passes that along, so that it counts only while it lasts.
   */
  settle(ref: string, by: string | null, now: number, lease: Lease | null = null): void {
    this.#transaction(() => {
      if (lease !== null) this.#requireLease(lease, now);
      this.#settle(ref, by, now);
    });
  }

  #settle(ref: string, by: string | null, now: number): void {
    const reason = by === null ? "nothing of it is in place any more" : `undone by ${by}`;
    const stopped = this.#db
      .prepare(
        `SELECT ref FROM plans WHERE ref = ?1 OR (ref IS NOT ?2 AND status = 'recovery_required'
            AND json_extract(body, '$.recovers') = ?1)`,
      )
      .all(ref, by);
    for (const row of stopped) {
      const one = String(row["ref"]);
      this.#append(one, now, { kind: "status", status: "failed", reason });
      this.#unlock(one);
    }
  }
}
