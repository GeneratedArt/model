import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { openPrivateDatabase } from "../../../packages/evidence-store/src/index.ts";
import { RIGHTS_PURPOSES, type Purpose } from "../../rights/src/index.ts";

export type Status = "granted" | "withdrawn" | "superseded" | "reauthorized";
export interface Scope {
  readonly subject: string;
  readonly revision: string;
  readonly purpose: Purpose;
  readonly scope: string;
}
export interface GrantRef extends Scope {
  readonly decision: string;
}
export interface Event extends GrantRef {
  readonly version: 1;
  readonly project: string;
  readonly epoch: number;
  readonly effectiveAt: string;
  readonly expiresAt: string | null;
  readonly status: Status;
}
export interface Head {
  readonly project: string;
  readonly epoch: number;
  readonly digest: string;
  readonly effectiveAt: string;
}

const ZERO_TIME = "1970-01-01T00:00:00.000Z";
const LIMIT = 10_000;
const STATUS = ["granted", "withdrawn", "superseded", "reauthorized"];
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(v);
export const instant = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{12}Z$/u.test(v) &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v;

function refuse(code: string): never {
  throw new Error(code);
}

function eventOf(value: unknown): Event {
  if (
    !isPlainObject(value) ||
    Object.keys(value).sort().join() !==
      "decision,effectiveAt,epoch,expiresAt,project,purpose,revision,scope,status,subject,version" ||
    value["version"] !== 1 ||
    !id(value["project"]) ||
    !id(value["subject"]) ||
    !id(value["revision"]) ||
    !id(value["scope"]) ||
    !id(value["decision"]) ||
    !instant(value["effectiveAt"]) ||
    (value["expiresAt"] !== null &&
      (!instant(value["expiresAt"]) || value["expiresAt"] <= value["effectiveAt"])) ||
    !RIGHTS_PURPOSES.includes(value["purpose"] as Purpose) ||
    !STATUS.includes(value["status"] as string) ||
    !Number.isSafeInteger(value["epoch"]) ||
    (value["epoch"] as number) < 1 ||
    (value["epoch"] as number) > LIMIT
  )
    refuse("invalid_revocation_event");
  return value as unknown as Event;
}

const keyOf = ({ subject, revision, purpose, scope }: Scope) =>
  JSON.stringify([subject, revision, purpose, scope]);

function initial(project: string): Head {
  return {
    project,
    epoch: 0,
    digest: structuredDigest("revocation-journal-genesis/1", project),
    effectiveAt: ZERO_TIME,
  };
}

function advance(
  head: Head,
  event: Event,
  latest: Map<string, Event>,
  seenGrants: Set<string>,
): Head {
  if (
    event.project !== head.project ||
    event.epoch !== head.epoch + 1 ||
    event.effectiveAt < head.effectiveAt
  )
    refuse("revocation_history_discontinuity");
  const key = keyOf(event);
  const old = latest.get(key);
  const positive = event.status === "granted" || event.status === "reauthorized";
  const decisionKey = JSON.stringify([key, event.decision]);
  if (
    (positive && seenGrants.has(decisionKey)) ||
    (event.status === "granted" && old !== undefined) ||
    (event.status === "reauthorized" &&
      (old === undefined || !["withdrawn", "superseded"].includes(old.status)))
  )
    refuse("invalid_grant_transition");
  if (positive) seenGrants.add(decisionKey);
  latest.set(key, event);
  return {
    project: head.project,
    epoch: event.epoch,
    digest: structuredDigest("revocation-journal-event/1", { previous: head.digest, event }),
    effectiveAt: event.effectiveAt,
  };
}

export const sameHead = (a: Head, b: Head): boolean =>
  a.project === b.project &&
  a.epoch === b.epoch &&
  a.digest === b.digest &&
  a.effectiveAt === b.effectiveAt;

/** Authoritative storage. Keep it outside every disposable index and its backups. */
export class Journal {
  readonly #db: DatabaseSync;
  readonly #project: string;

  private constructor(db: DatabaseSync, project: string) {
    this.#db = db;
    this.#project = project;
  }

  static initialize(path: string, project: string): Journal {
    if (!id(project) || existsSync(path)) refuse("journal_initialization_refused");
    const db = openPrivateDatabase(path);
    try {
      db.exec(`
        CREATE TABLE journal_project (name TEXT NOT NULL PRIMARY KEY) STRICT;
        CREATE TABLE journal_events (epoch INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;
      `);
      db.prepare("INSERT INTO journal_project VALUES (?)").run(project);
      return new Journal(db, project);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  static open(path: string, project: string): Journal {
    if (!id(project) || !existsSync(path)) refuse("revocation_journal_unavailable");
    const db = openPrivateDatabase(path);
    try {
      const row = db.prepare("SELECT name FROM journal_project").all();
      if (row.length !== 1 || row[0]?.["name"] !== project) refuse("revocation_project_mismatch");
      const journal = new Journal(db, project);
      journal.inspect();
      return journal;
    } catch {
      db.close();
      return refuse("revocation_journal_unavailable");
    }
  }

  close(): void {
    this.#db.close();
  }

  inspect() {
    const rows = this.#db
      .prepare("SELECT epoch, body FROM journal_events ORDER BY epoch LIMIT ?")
      .all(LIMIT + 1);
    if (rows.length > LIMIT) refuse("revocation_history_limit");
    const latest = new Map<string, Event>();
    const seenGrants = new Set<string>();
    let head = initial(this.#project);
    const checkpoints = [head];
    const events = rows.map((row) => {
      const event = eventOf(JSON.parse(String(row["body"])));
      if (row["epoch"] !== event.epoch) refuse("revocation_history_discontinuity");
      head = advance(head, event, latest, seenGrants);
      checkpoints.push(head);
      return event;
    });
    return { head, events, latest, seenGrants, checkpoints };
  }

  append(raw: Event): Head {
    const event = eventOf(raw);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.inspect();
      const prior = current.events[event.epoch - 1];
      if (prior !== undefined) {
        if (structuredDigest("replay", prior) !== structuredDigest("replay", event)) {
          refuse("revocation_epoch_conflict");
        }
        this.#db.exec("COMMIT");
        return current.head;
      }
      const head = advance(current.head, event, current.latest, current.seenGrants);
      this.#db
        .prepare("INSERT INTO journal_events VALUES (?, ?)")
        .run(event.epoch, JSON.stringify(event));
      this.#db.exec("COMMIT");
      return head;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

export type PermissionState = "eligible" | "unknown" | "withdrawn" | "superseded" | "expired";
export interface Replay {
  readonly head: Head;
  readonly at: string;
  permission(ref: GrantRef): PermissionState;
}

export type Authority = (at: string) => Replay;

function verifiedReplay(
  journal: Journal,
  trusted: Head | null,
  at: string,
  previous: Head | null,
): Replay {
  const { head, latest, checkpoints } = journal.inspect();
  if (trusted === null || !sameHead(head, trusted)) refuse("revocation_checkpoint_unavailable");
  if (!instant(at) || at < head.effectiveAt) refuse("revocation_clock_regression");
  if (previous !== null) {
    const ancestor = checkpoints[previous.epoch];
    if (ancestor === undefined || !sameHead(ancestor, previous))
      refuse("revocation_checkpoint_regression");
  }
  return {
    head,
    at,
    permission(ref) {
      const event = latest.get(keyOf(ref));
      if (event === undefined) return "unknown";
      if (event.status === "withdrawn" || event.status === "superseded") return event.status;
      if (event.decision !== ref.decision) return "superseded";
      return event.expiresAt !== null && at >= event.expiresAt ? "expired" : "eligible";
    },
  };
}

export function replay(journal: Journal, trusted: Head | null, at: string): Replay {
  return verifiedReplay(journal, trusted, at, null);
}

export function authority(journal: Journal, latest: () => Head | null): Authority {
  let lastRead = ZERO_TIME;
  let previous: Head | null = null;
  return (at) => {
    if (!instant(at) || at < lastRead) refuse("revocation_clock_regression");
    const view = verifiedReplay(journal, latest(), at, previous);
    previous = view.head;
    lastRead = at;
    return view;
  };
}
