import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  CLASSIFICATIONS,
  ContractError,
  resolveEvidence,
  structuredDigest,
  validateRecord,
  type Claim,
  type Decision,
  type EvidenceRecord,
  type Receipt,
  type SourceRef,
} from "@generatedart/contracts";
import { openPrivateDatabase } from "@generatedart/evidence-store";
import { repairProblems, unsettledRuns, type Repair } from "./repair.ts";
import { statementProblems } from "./sanitize.ts";

/** Times are compared as text, so any other form would sort wrongly and revive what has expired. */
function checkTime(at: string): void {
  const time = new Date(at);
  if (Number.isNaN(time.getTime()) || time.toISOString() !== at) {
    throw new ContractError("semantic_violation", "time must be UTC with milliseconds");
  }
}

export type State = Claim["status"];

/** Answers whether a source may be used for a purpose now. Errors count as no. */
export interface GrantPort {
  permits(request: {
    readonly sourceId: string;
    readonly sourceDigest: string;
    readonly purpose: string;
    readonly at: string;
  }): boolean;
}

export interface Submission {
  readonly claim: Claim;
  /** What the claim is about, such as `preview.job`. Two active claims cannot share one. */
  readonly topic: string;
  readonly sources: readonly SourceRef[];
  readonly repair: Repair | null;
  /** Everyone else who did the work, such as whoever wrote the fix. None of them may approve it. */
  readonly participants: readonly string[];
}

export interface Result {
  readonly state: State;
  readonly reasons: readonly string[];
  /** True when this exact record was handled before and nothing changed. */
  readonly replayed: boolean;
}

export interface Generation {
  readonly schema: "memory-generation/1";
  readonly number: number;
  readonly parent: number | null;
  readonly project: string;
  readonly createdAt: string;
  readonly members: readonly { readonly id: string; readonly digest: string }[];
  /** Head of the history when this was built. */
  readonly history: string;
  readonly revocations: number;
  readonly digest: string;
}

export interface Revocation {
  readonly seq: number;
  /** The same for one source or receipt under every seal. Null for other records. */
  readonly identity: string | null;
  /** Stands for the ID of a source or receipt, so another one that reuses it can be flagged. */
  readonly name: string | null;
  readonly digest: string;
  readonly reason: string;
  readonly at: string;
}

export interface HistoryEntry {
  readonly seq: number;
  readonly subject: string;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly by: string;
  readonly at: string;
  readonly previous: string;
  readonly digest: string;
}

export interface Lesson {
  readonly claim: Claim;
  readonly topic: string;
  /** Whether somebody other than the repairer reran the check. */
  readonly rerun: boolean;
  readonly generation: number;
  readonly score: number;
}

export interface Use {
  readonly purpose: string;
  readonly at: string;
}

export interface Derived {
  /** `passage`, `vector`, `answer` and `cache` are all removed the same way. */
  readonly kind: "passage" | "vector" | "answer" | "cache";
  readonly key: string;
  readonly value: string;
  /** Digests of claims, sources or other derived values. */
  readonly dependsOn: readonly string[];
}

export interface Snapshot {
  readonly schema: "memory-snapshot/2";
  readonly project: string;
  readonly tables: Readonly<Record<string, readonly Record<string, string | number | null>[]>>;
  readonly digest: string;
}

export interface MemoryOptions {
  readonly project: string;
  /** Who may admit and revoke. Nobody else's decision has any effect. */
  readonly admitters: ReadonlySet<string>;
  readonly grants: GrantPort;
  /** Host-owned lookup of exact records in an independently controlled evidence ledger. */
  readonly authority?: (record: SourceRef | Receipt | Decision, at: string) => boolean;
  /** Called between the steps of a publication. Tests throw here to simulate a crash. */
  readonly onStep?: (step: "staged") => void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS records (
  digest TEXT PRIMARY KEY, id TEXT NOT NULL, schema TEXT NOT NULL, body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS claims (
  digest TEXT PRIMARY KEY, id TEXT NOT NULL, topic TEXT NOT NULL, state TEXT NOT NULL,
  reasons TEXT NOT NULL, author TEXT NOT NULL, participants TEXT NOT NULL,
  expiresAt TEXT, decisionExpiresAt TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS claims_id ON claims(id);
CREATE TABLE IF NOT EXISTS links (
  "from" TEXT NOT NULL, "to" TEXT NOT NULL, kind TEXT NOT NULL,
  PRIMARY KEY ("from", "to", kind)
) STRICT;
CREATE INDEX IF NOT EXISTS links_to ON links("to");
CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, digest TEXT) STRICT;
CREATE TABLE IF NOT EXISTS decisions (digest TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS revocations (
  seq INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, reason TEXT NOT NULL, at TEXT NOT NULL,
  identity TEXT, name TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS identities (
  digest TEXT PRIMARY KEY, identity TEXT NOT NULL, name TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS identities_same ON identities(identity);
CREATE TABLE IF NOT EXISTS refusals (
  decision TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (decision, reason)
) STRICT;
CREATE TABLE IF NOT EXISTS generations (
  number INTEGER PRIMARY KEY, state TEXT NOT NULL, manifest TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS members (
  generation INTEGER NOT NULL, claim TEXT NOT NULL, PRIMARY KEY (generation, claim)
) STRICT;
CREATE TABLE IF NOT EXISTS derived (
  digest TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  UNIQUE (kind, key)
) STRICT;
CREATE TABLE IF NOT EXISTS history (
  seq INTEGER PRIMARY KEY, subject TEXT NOT NULL, id TEXT NOT NULL, "from" TEXT NOT NULL,
  "to" TEXT NOT NULL, reason TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL,
  previous TEXT NOT NULL, digest TEXT NOT NULL
) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(claim UNINDEXED, text);
`;

/** Everything needed to rebuild. The search table is derived from it. */
const TABLES = [
  "meta",
  "records",
  "claims",
  "links",
  "sources",
  "decisions",
  "revocations",
  "identities",
  "refusals",
  "generations",
  "members",
  "derived",
  "history",
] as const;

const GENESIS = structuredDigest("memory-history/1", null);

/** As in the contract. Another spelling would also slip past the check for self-review. */
const PRINCIPAL = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TOPIC = /^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/;

/** A claim's links to its receipts: the rerun, the fix, the failure and any other run. */
const RUNS = "'verified_by', 'fixed_by', 'failed_in', 'considered'";

/**
 * Links that carry standing. Taking away the target takes away what points at it. All of them
 * start at a claim. `reruns` and `repairs` join receipts and are shared by every claim that names
 * the same ones, so a bad submission could use them to pull down a good claim.
 */
const RESTS_ON = `'evidence', 'derived_from', ${RUNS}, 'unsettled', 'decided_by'`;

/** Written into the file. A file of another format is refused and never read halfway. */
const FORMAT = 2;

type Row = Record<string, string | number | null>;

/**
 * What a source or receipt is, whenever it was sealed. The digest also covers the time of the
 * record, so the same thing sealed twice has two digests. An ID alone is not enough, because
 * anyone can put a known ID on another receipt.
 */
function identityOf(record: SourceRef | Receipt): string {
  if (record.schema === "SourceRef") {
    const { project, id, content } = record;
    return structuredDigest("memory-identity/1", [project, id, content.digest]);
  }
  const rest = Object.entries(record).filter(([k]) => k !== "digest" && k !== "createdAt");
  return structuredDigest("memory-identity/1", Object.fromEntries(rest));
}
const nameOf = ({ schema, project, id }: SourceRef | Receipt): string =>
  structuredDigest("memory-name/1", [schema, project, id]);

/** Stands in the history for a withdrawn record that has not arrived yet. */
const UNSEEN = "unseen";

/** The reason a reviewer gives after checking that a fix did not change its test. */
const TEST_CHECKED = "test_definition_checked";
/** The reason for accepting a receipt that carries the ID of a different, revoked one. */
const ID_CHECKED = "reused_receipt_id_checked";
const rank = (c: unknown): number => {
  const i = (CLASSIFICATIONS as readonly unknown[]).indexOf(c);
  return i < 0 ? CLASSIFICATIONS.length : i;
};

/**
 * Admitted lessons for one project. The published generation decides which claims are in force.
 * Revocation, expiry, changed evidence and grants are checked on every read, so no generation,
 * old or new, can serve a claim that lost its standing.
 */
export class Memory {
  readonly #db: DatabaseSync;
  readonly #options: MemoryOptions;
  readonly #damaged: boolean;

  constructor(location: string, options: MemoryOptions) {
    this.#options = options;
    this.#db = openPrivateDatabase(location);
    this.#db.exec("PRAGMA journal_mode = TRUNCATE; PRAGMA secure_delete = ON;");
    const { n } = this.#get("SELECT count(*) AS n FROM sqlite_master") ?? {};
    if (n !== 0 && this.#get("PRAGMA user_version")?.["user_version"] !== FORMAT) {
      this.#db.close();
      throw new Error("memory file has another format: it was made by another version");
    }
    this.#db.exec(`PRAGMA user_version = ${FORMAT};`);
    this.#db.exec(SCHEMA);
    this.#db.exec("INSERT INTO search(search, rank) VALUES ('secure-delete', 1)");
    const project = this.#meta("project");
    if (project === null) this.#setMeta("project", options.project);
    else if (project !== options.project) throw new Error("memory belongs to another project");
    const authenticated = this.#meta("authenticated") === "1";
    if (authenticated && options.authority === undefined) {
      this.#db.close();
      throw new Error("memory needs its evidence authority");
    }
    if (!authenticated && options.authority !== undefined) {
      if (this.head() !== GENESIS) {
        this.#db.close();
        throw new Error("authenticated memory needs an empty ledger");
      }
      this.#setMeta("authenticated", "1");
    }
    // A file that was edited from outside is not served. `verify` says what is wrong with it.
    this.#damaged = this.verify().length > 0;
  }

  #sound(): void {
    if (this.#damaged) throw new Error("memory failed verification");
  }

  close(): void {
    this.#db.close();
  }

  get authenticated(): boolean {
    return this.#options.authority !== undefined;
  }

  #trusted(record: SourceRef | Receipt | Decision, at: string): boolean {
    try {
      return (
        this.#options.authority === undefined ||
        (this.#options.authority(record, at) as unknown) === true
      );
    } catch {
      return false;
    }
  }

  #record(digest: string): EvidenceRecord | undefined {
    const body = this.#get("SELECT body FROM records WHERE digest = ?", digest)?.["body"];
    return typeof body === "string" ? validateRecord(JSON.parse(body)) : undefined;
  }

  #run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.#db.prepare(sql).run(...values).changes);
  }
  #all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...values) as Row[];
  }
  #get(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...values) as Row | undefined;
  }
  #meta(key: string): string | null {
    const row = this.#get("SELECT value FROM meta WHERE key = ?", key);
    return row === undefined ? null : String(row["value"]);
  }
  #setMeta(key: string, value: string): void {
    this.#run("INSERT OR REPLACE INTO meta VALUES (?, ?)", key, value);
  }
  #transaction<T>(body: () => T): T {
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

  /** Each entry covers the one before it, so an edited or missing entry is detectable. */
  #log(entry: Omit<HistoryEntry, "seq" | "previous" | "digest">): void {
    const last = this.#get("SELECT seq, digest FROM history ORDER BY seq DESC LIMIT 1");
    const seq = Number(last?.["seq"] ?? 0) + 1;
    const previous = String(last?.["digest"] ?? GENESIS);
    const digest = structuredDigest("memory-history/1", { ...entry, seq, previous });
    this.#run(
      "INSERT INTO history VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      seq,
      entry.subject,
      entry.id,
      entry.from,
      entry.to,
      entry.reason,
      entry.by,
      entry.at,
      previous,
      digest,
    );
  }

  #keep(record: EvidenceRecord): void {
    this.#run(
      "INSERT OR IGNORE INTO records VALUES (?, ?, ?, ?)",
      record.digest,
      record.id,
      record.schema,
      JSON.stringify(record),
    );
  }
  #link(from: string, to: string, kind: string): void {
    this.#run("INSERT OR IGNORE INTO links VALUES (?, ?, ?)", from, to, kind);
  }

  state(digest: string): { state: State; reasons: string[] } | null {
    const row = this.#get("SELECT state, reasons FROM claims WHERE digest = ?", digest);
    if (row === undefined) return null;
    return {
      state: String(row["state"]) as State,
      reasons: JSON.parse(String(row["reasons"])) as string[],
    };
  }

  #move(digest: string, to: State, reasons: readonly string[], by: string, at: string): void {
    const row = this.#get("SELECT id, state FROM claims WHERE digest = ?", digest);
    if (row === undefined) throw new Error("unknown claim");
    this.#run(
      "UPDATE claims SET state = ?, reasons = ? WHERE digest = ?",
      to,
      JSON.stringify(reasons),
      digest,
    );
    this.#log({
      subject: digest,
      id: String(row["id"]),
      from: String(row["state"]),
      to,
      reason: reasons.join(",") || "ok",
      by,
      at,
    });
    if (to === "quarantined" || to === "revoked") this.#invalidate(digest);
  }

  /** Takes a claim as far as `pending`. Nothing submitted can approve itself. */
  submit(input: Submission, at: string): Result {
    checkTime(at);
    const claim = validateRecord(input.claim);
    if (claim.schema !== "Claim") throw new ContractError("unknown_schema", "not a claim");
    if (claim.project !== this.#options.project) {
      throw new ContractError("project_mismatch", "claim belongs to another project");
    }
    if (claim.status !== "received") {
      throw new ContractError("semantic_violation", "a submission is always `received`", "/status");
    }
    // The topic is stored and searched, so it gets the same check as the statement.
    if (
      input.topic.length > 100 ||
      !TOPIC.test(input.topic) ||
      statementProblems(input.topic).length > 0
    ) {
      throw new ContractError("semantic_violation", "topic must be a short plain name");
    }
    if (!input.participants.every((p) => PRINCIPAL.test(p))) {
      throw new ContractError("semantic_violation", "a participant is a principal ID");
    }
    const runs = input.repair;
    const named = runs === null ? [] : [runs.failure, runs.repair, runs.rerun, ...runs.others];
    const free = named.flatMap((r) => [
      ...r.checks.map((c) => c.id),
      ...r.artifacts.map((a) => a.name),
    ]);
    if (free.some((text) => statementProblems(text).length > 0)) {
      throw new ContractError("semantic_violation", "a receipt names something private");
    }
    this.#sound();
    return this.#transaction(() => {
      const known = this.state(claim.digest);
      if (known !== null) return { ...known, replayed: true };
      const gone = this.#get(
        "SELECT 1 FROM claims WHERE id = ? AND state = 'revoked' LIMIT 1",
        claim.id,
      );
      if (gone !== undefined || this.#revoked(claim.digest)) {
        throw new ContractError("semantic_violation", "claim was revoked");
      }
      const receipts: Receipt[] = input.repair
        ? [
            input.repair.failure,
            input.repair.repair,
            input.repair.rerun,
            ...input.repair.others,
          ].map((r) => {
            const record = validateRecord(r);
            if (record.schema !== "Receipt") {
              throw new ContractError("unknown_schema", "not a receipt");
            }
            return record;
          })
        : [];
      const people = [
        ...new Set([
          claim.provenance.producer,
          ...input.participants,
          ...receipts.map((r) => r.actor.id),
        ]),
      ];
      this.#run(
        "INSERT INTO claims VALUES (?, ?, ?, 'received', '[]', ?, ?, ?, NULL)",
        claim.digest,
        claim.id,
        input.topic,
        claim.provenance.producer,
        JSON.stringify(people),
        claim.expiresAt,
      );
      this.#log({
        subject: claim.digest,
        id: claim.id,
        from: "none",
        to: "received",
        reason: this.#terms(claim.digest),
        by: claim.provenance.producer,
        at,
      });
      const problems = this.#validate(input, claim, receipts, at);
      if (problems.length > 0) return this.#quarantine(claim, problems, at);
      this.#move(claim.digest, "validated", [this.#basis(claim.digest)], "memory", at);
      // The statement is stored only once it is known to be safe to store.
      const unsafe = statementProblems(claim.statement);
      if (unsafe.length > 0) return this.#quarantine(claim, unsafe, at);
      this.#keep(claim);
      this.#move(claim.digest, "sanitized", [], "memory", at);
      const flags = this.#reusedId(claim.digest) ? ["receipt_id_was_revoked"] : [];
      this.#move(claim.digest, "pending", flags, "memory", at);
      return { state: "pending", reasons: flags, replayed: false };
    });
  }

  /** Digest of what a claim was submitted with, kept in the history so `verify` can compare. */
  #terms(digest: string): string {
    const row = this.#get(
      "SELECT topic, author, participants, expiresAt FROM claims WHERE digest = ?",
      digest,
    );
    const trust = this.#meta("authenticated") === "1" ? { authenticated: true } : {};
    return structuredDigest("memory-claim/1", { ...row, ...trust });
  }

  /** Digest of everything a claim points at, kept in the history for the same reason. */
  #basis(digest: string): string {
    const rows = this.#all(
      `SELECT "to", kind FROM links WHERE "from" = ? AND kind <> 'decided_by' ORDER BY kind, "to"`,
      digest,
    );
    return structuredDigest(
      "memory-basis/1",
      rows.map((r) => [r["kind"] ?? null, r["to"] ?? null]),
    );
  }

  #quarantine(claim: Claim, reasons: string[], at: string): Result {
    this.#move(claim.digest, "quarantined", reasons, "memory", at);
    return { state: "quarantined", reasons, replayed: false };
  }

  #validate(input: Submission, claim: Claim, receipts: readonly Receipt[], at: string): string[] {
    const out: string[] = [];
    const sources = new Map<string, SourceRef>();
    for (const s of input.sources) {
      const source = validateRecord(s);
      if (source.schema === "SourceRef") sources.set(source.id, source);
    }
    const cited = claim.evidence.flatMap((e) => sources.get(e.sourceId) ?? []);
    for (const record of [...new Set(cited), ...receipts]) this.#identify(record, at);
    try {
      for (const source of resolveEvidence(claim, (id) => sources.get(id))) {
        if (!this.#trusted(source, at)) out.push("source_not_authenticated");
        if (this.#revoked(source.digest)) out.push("source_revoked");
        const current = this.#get("SELECT digest FROM sources WHERE id = ?", source.id);
        if (current !== undefined && current["digest"] !== source.digest) out.push("source_stale");
        else {
          this.#run("INSERT OR IGNORE INTO sources VALUES (?, ?)", source.id, source.digest);
          this.#keep(source);
          this.#link(claim.digest, source.digest, "evidence");
        }
      }
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      out.push(error.code);
    }
    for (const parent of claim.provenance.derivedFrom) {
      if (this.#revoked(parent)) out.push("derived_from_revoked");
      this.#link(claim.digest, parent, "derived_from");
    }
    for (const old of claim.supersedes) {
      const row = this.#get(
        "SELECT digest FROM claims WHERE id = ? AND digest = ?",
        old.id,
        old.digest,
      );
      if (row === undefined) out.push("supersedes_unknown_claim");
      else this.#link(claim.digest, old.digest, "supersedes");
    }
    if (input.repair !== null) {
      out.push(...repairProblems(input.repair));
      if (receipts.some((r) => r.project !== claim.project)) out.push("receipt_of_another_project");
      if (
        claim.provenance.evidenceClass === "observed" &&
        receipts.some((r) => r.provenance.evidenceClass === "synthetic")
      ) {
        out.push("observed_claim_on_synthetic_run");
      }
      if (receipts.some((r) => rank(r.classification) > rank(claim.classification))) {
        out.push("less_restricted_than_receipt");
      }
      if (receipts.some((r) => this.#revoked(r.digest))) out.push("receipt_revoked");
      if (receipts.some((r) => !this.#trusted(r, at))) out.push("receipt_not_authenticated");
      else for (const r of receipts) this.#keep(r);
      const { failure, repair, rerun, others } = input.repair;
      this.#link(claim.digest, rerun.digest, "verified_by");
      this.#link(rerun.digest, repair.digest, "reruns");
      this.#link(repair.digest, failure.digest, "repairs");
      this.#link(claim.digest, repair.digest, "fixed_by");
      this.#link(claim.digest, failure.digest, "failed_in");
      for (const r of others) this.#link(claim.digest, r.digest, "considered");
      for (const r of unsettledRuns(input.repair)) this.#link(claim.digest, r.digest, "unsettled");
    }
    return [...new Set(out)];
  }

  /** Applies an admission or revocation. Refusals are recorded with the reason. */
  decide(value: Decision, at: string): Result & { applied: boolean } {
    checkTime(at);
    const d = validateRecord(value);
    if (d.schema !== "Decision") throw new ContractError("unknown_schema", "not a decision");
    if (d.project !== this.#options.project) {
      throw new ContractError("project_mismatch", "decision belongs to another project");
    }
    this.#sound();
    return this.#transaction(() => {
      const target = d.target.digest;
      const now = (): { state: State; reasons: string[] } =>
        this.state(target) ?? this.#withdrawal(target);
      if (this.#get("SELECT 1 FROM decisions WHERE digest = ?", d.digest) !== undefined) {
        return { ...now(), replayed: true, applied: false };
      }
      // A refusal that may pass later, and any refused revocation, can be tried again. It is
      // written down once, however often that happens.
      const refuse = (reason: string, final = true): Result & { applied: boolean } => {
        const { state } = now();
        if (final && d.kind !== "revocation") {
          this.#run("INSERT INTO decisions VALUES (?)", d.digest);
        } else {
          const seen = "SELECT 1 FROM refusals WHERE decision = ? AND reason = ?";
          if (this.#get(seen, d.digest, reason) !== undefined) {
            return { state, reasons: [reason], replayed: true, applied: false };
          }
          this.#run("INSERT INTO refusals VALUES (?, ?)", d.digest, reason);
        }
        const held = this.state(target) === null ? "none" : state;
        const id = this.#get("SELECT id FROM claims WHERE digest = ?", target)?.["id"];
        this.#log({
          subject: target,
          id: String(id ?? "unknown"),
          from: held,
          to: held,
          reason: `refused:${reason}`,
          by: d.decidedBy.id,
          at,
        });
        return { state, reasons: [reason], replayed: false, applied: false };
      };
      if (!this.#options.admitters.has(d.decidedBy.id)) return refuse("not_an_admitter", false);
      if (!this.#trusted(d, at)) return refuse("decision_not_authenticated", false);
      if (this.#revoked(d.digest)) return refuse("decision_revoked");
      if (d.createdAt > at || (d.expiresAt !== null && d.expiresAt <= at)) {
        return refuse("decision_not_current", false);
      }
      if (d.kind === "revocation") {
        // A record that has not arrived is refused when it does. Until then nothing was
        // withdrawn, and the answer must not suggest that it was.
        const early = !this.#seen(target);
        this.#run("INSERT INTO decisions VALUES (?)", d.digest);
        this.#keep(d);
        this.#revoke(target, d.reasons.join(","), d.decidedBy.id, at);
        return { ...now(), replayed: false, applied: !early };
      }
      if (d.kind !== "admission") return refuse("not_an_admission");
      const row = this.#get("SELECT * FROM claims WHERE digest = ?", target);
      if (row === undefined) return refuse("unknown_target", false);
      // The contract only compares the names inside the decision, so check them against ours.
      if (row["author"] !== d.target.authoredBy) return refuse("author_mismatch");
      if ((JSON.parse(String(row["participants"])) as string[]).includes(d.decidedBy.id)) {
        return refuse("self_review");
      }
      if (row["state"] !== "pending") return refuse("not_pending");
      if (d.verdict === "abstain") return refuse("abstained");
      if (d.verdict === "approve") {
        const reason = this.#admissible(row, d, at);
        if (reason !== null) return refuse(reason);
      }
      this.#run("INSERT INTO decisions VALUES (?)", d.digest);
      this.#keep(d);
      this.#link(target, d.digest, "decided_by");
      if (d.verdict !== "approve") {
        this.#move(target, "quarantined", d.reasons, d.decidedBy.id, at);
        return { ...now(), replayed: false, applied: true };
      }
      for (const old of this.#replaced(target, String(row["id"]))) {
        this.#move(old, "superseded", ["replaced"], d.decidedBy.id, at);
      }
      this.#run("UPDATE claims SET decisionExpiresAt = ? WHERE digest = ?", d.expiresAt, target);
      this.#move(target, "approved", d.reasons, d.decidedBy.id, at);
      return { ...now(), replayed: false, applied: true };
    });
  }

  #replaced(digest: string, id: string): string[] {
    return this.#all(
      `SELECT digest FROM claims WHERE state = 'approved' AND digest <> ? AND (id = ?
         OR digest IN (SELECT "to" FROM links WHERE "from" = ? AND kind = 'supersedes'))`,
      digest,
      id,
      digest,
    ).map((r) => String(r["digest"]));
  }

  #admissible(row: Row, d: Decision, at: string): string | null {
    const digest = String(row["digest"]);
    if (row["expiresAt"] !== null && String(row["expiresAt"]) <= at) return "claim_expired";
    if (this.#staleSources(digest)) return "evidence_changed";
    if (this.authenticated && !this.#proofsCurrent(digest, at, d))
      return "evidence_not_authenticated";
    if (!this.#parents(digest).every((p) => this.#stands(p, at))) return "parent_not_in_force";
    if (this.#overtaken(digest, String(row["id"]))) return "newer_claim_exists";
    // The reviewer must point at evidence this claim actually rests on.
    const graph = new Set(this.trace(digest).nodes.map((n) => n.digest));
    if (!d.evidence.every((e) => graph.has(e.digest) && e.digest !== digest)) {
      return "evidence_not_linked_to_claim";
    }
    const rerun = this.#get(
      `SELECT "to" FROM links WHERE "from" = ? AND kind = 'verified_by'`,
      digest,
    )?.["to"];
    if (rerun !== undefined && !d.evidence.some((e) => e.digest === rerun)) {
      return "rerun_not_reviewed";
    }
    if (rerun !== undefined && !d.reasons.includes(TEST_CHECKED)) return "test_change_not_reviewed";
    if (this.#reusedId(digest) && !d.reasons.includes(ID_CHECKED)) {
      return "revoked_receipt_id_not_reviewed";
    }
    const reviewed = new Set(d.evidence.map((e) => e.digest));
    const unsettled = this.#all(
      `SELECT "to" AS d FROM links WHERE "from" = ? AND kind = 'unsettled'`,
      digest,
    );
    if (!unsettled.every((r) => reviewed.has(String(r["d"])))) return "unsettled_run_not_reviewed";
    const own = rank(this.#classification(digest));
    if (this.#parents(digest).some((p) => rank(this.#classification(p)) > own)) {
      return "less_restricted_than_parent";
    }
    const replaced = new Set(this.#replaced(digest, String(row["id"])));
    const rival = this.#all(
      "SELECT digest FROM claims WHERE lower(topic) = lower(?) AND state = 'approved' AND digest <> ?",
      row["topic"] ?? "",
      digest,
    ).some((r) => !replaced.has(String(r["digest"])));
    return rival ? "conflicts_with_active_claim" : null;
  }

  /** A newer version was approved, or an admitted claim already replaced this one. */
  #overtaken(digest: string, id: string): boolean {
    const replaced = this.#get(
      `SELECT 1 FROM links l JOIN claims c ON c.digest = l."from"
       WHERE l."to" = ? AND l.kind = 'supersedes' AND c.state IN ('approved', 'superseded')`,
      digest,
    );
    if (replaced !== undefined) return true;
    const versions = this.#all(
      `SELECT c.digest, c.state FROM claims c JOIN records r ON r.digest = c.digest
       JOIN history h ON h.subject = c.digest AND h."to" = 'received'
       WHERE c.id = ? ORDER BY json_extract(r.body, '$.createdAt') DESC, h.seq DESC`,
      id,
    );
    const newer = versions.slice(
      0,
      versions.findIndex((v) => v["digest"] === digest),
    );
    return newer.some((v) => v["state"] === "approved" || v["state"] === "superseded");
  }

  #classification(digest: string): unknown {
    return this.#get(
      "SELECT json_extract(body, '$.classification') AS c FROM records WHERE digest = ?",
      digest,
    )?.["c"];
  }

  #parents(digest: string): string[] {
    return this.#all(
      `SELECT "to" AS d FROM links WHERE "from" = ? AND kind = 'derived_from'`,
      digest,
    ).map((r) => String(r["d"]));
  }

  #proofsCurrent(digest: string, at: string, pending?: Decision): boolean {
    const links = this.#all(
      `SELECT "to" AS d, kind FROM links WHERE "from" = ?
       AND kind IN ('evidence', 'decided_by', ${RUNS})`,
      digest,
    );
    const sources = links.filter(({ kind }) => kind === "evidence");
    const claim = this.#get("SELECT author, participants FROM claims WHERE digest = ?", digest);
    const approval =
      pending ?? this.#record(String(links.find(({ kind }) => kind === "decided_by")?.["d"]));
    if (
      sources.length === 0 ||
      approval?.schema !== "Decision" ||
      approval.kind !== "admission" ||
      approval.verdict !== "approve" ||
      approval.target.digest !== digest ||
      approval.target.authoredBy !== claim?.["author"] ||
      approval.createdAt > at ||
      (approval.expiresAt !== null && approval.expiresAt <= at) ||
      this.#revoked(approval.digest) ||
      (JSON.parse(String(claim["participants"] ?? "[]")) as string[]).includes(
        approval.decidedBy.id,
      ) ||
      !this.#options.admitters.has(approval.decidedBy.id) ||
      !this.#trusted(approval, at)
    )
      return false;
    if (!sources.every(({ d }) => approval.evidence.some(({ digest: cited }) => cited === d)))
      return false;
    return links.every(({ d, kind }) => {
      if (kind === "decided_by") return true;
      const record = this.#record(String(d));
      return (
        (record?.schema === "SourceRef" || record?.schema === "Receipt") &&
        this.#trusted(record, at)
      );
    });
  }

  /** Whether a claim or source still holds, together with everything it was derived from. */
  #stands(digest: string, at: string): boolean {
    if (this.#revoked(digest)) return false;
    const claim = this.#get(
      `SELECT state FROM claims WHERE digest = ? AND state IN ('approved', 'superseded')
         AND (expiresAt IS NULL OR expiresAt > ?)
         AND (decisionExpiresAt IS NULL OR decisionExpiresAt > ?)`,
      digest,
      at,
      at,
    );
    if (claim === undefined) {
      if (this.state(digest) !== null) return false;
      const known = this.#get(
        `SELECT r.schema, s.digest FROM records r LEFT JOIN sources s ON s.id = r.id
         WHERE r.digest = ?`,
        digest,
      );
      // Nobody has seen an unknown parent, so nothing can be said to rest on it.
      if (known === undefined) return false;
      if (known["schema"] === "Receipt")
        return this.#trustedRecord(digest, at) && this.#vouched(digest, at);
      return (
        known["schema"] !== "SourceRef" ||
        (known["digest"] === digest && this.#trustedRecord(digest, at))
      );
    }
    return (
      !this.#staleSources(digest) &&
      (!this.authenticated || this.#proofsCurrent(digest, at)) &&
      this.#parents(digest).every((p) => this.#stands(p, at))
    );
  }

  #trustedRecord(digest: string, at: string): boolean {
    if (!this.authenticated) return true;
    const record = this.#record(digest);
    return (
      (record?.schema === "SourceRef" || record?.schema === "Receipt") && this.#trusted(record, at)
    );
  }

  /**
   * IDs of everything a claim ends in, through the claims it was derived from. Usually these are
   * sources. A claim that rests on nothing ends in itself, so it needs a grant of its own.
   */
  #beneath(digest: string): { id: string; digest: string }[] {
    return this.#all(
      `WITH RECURSIVE t(d) AS (
         SELECT ? UNION SELECT l."to" FROM links l JOIN t ON l."from" = t.d
         WHERE l.kind IN ('evidence', 'derived_from')
       ) SELECT r.id, r.digest FROM t JOIN records r ON r.digest = t.d
       WHERE NOT EXISTS (SELECT 1 FROM links l
         WHERE l."from" = t.d AND l.kind IN ('evidence', 'derived_from'))`,
      digest,
    ).map((r) => ({ id: String(r["id"]), digest: String(r["digest"]) }));
  }

  /**
   * Whether an admitted claim that has not expired rests on this receipt. Until then nobody has
   * judged the run. Without a time, expiry is left to the next read.
   */
  #vouched(receipt: string, at: string | null = null): boolean {
    const rows = this.#all(
      `SELECT c.digest FROM links l JOIN claims c ON c.digest = l."from"
       WHERE l."to" = ?1 AND l.kind IN (${RUNS}) AND c.state IN ('approved', 'superseded')
         AND (?2 IS NULL OR c.expiresAt IS NULL OR c.expiresAt > ?2)
         AND (?2 IS NULL OR c.decisionExpiresAt IS NULL OR c.decisionExpiresAt > ?2)`,
      receipt,
      at,
    );
    return rows.some((r) => {
      const digest = String(r["digest"]);
      return (
        at === null ||
        (!this.#staleSources(digest) && (!this.authenticated || this.#proofsCurrent(digest, at)))
      );
    });
  }

  /**
   * Claims derived from a run whose fix or failure is this receipt. The join is read from a claim
   * that was admitted at some time, so a bad submission cannot join a genuine run to a bogus one,
   * and it does not matter in which order things are withdrawn.
   */
  #builtOn(receipt: string): string[] {
    return this.#all(
      `SELECT DISTINCT d."from" AS d FROM links own
       JOIN links run ON run."from" = own."from" AND (run.kind = 'verified_by'
         OR (run.kind = 'fixed_by' AND own.kind = 'failed_in'))
       JOIN links d ON d."to" = run."to" AND d.kind = 'derived_from'
       WHERE own."to" = ? AND own.kind IN ('fixed_by', 'failed_in')
         AND EXISTS (SELECT 1 FROM history h WHERE h.subject = own."from" AND h."to" = 'approved')
       ORDER BY d."from"`,
      receipt,
    ).map((r) => String(r["d"]));
  }

  /** Admitted claims derived from a receipt of this claim that no admitted claim vouches for now. */
  #unvouched(claim: string): string[] {
    const rows = this.#all(
      `SELECT DISTINCT c.digest, own."to" AS receipt FROM links own
       JOIN links l ON l."to" = own."to" AND l.kind = 'derived_from'
       JOIN claims c ON c.digest = l."from" AND c.state IN ('approved', 'superseded')
       WHERE own."from" = ? AND own.kind IN (${RUNS}) ORDER BY c.digest`,
      claim,
    );
    return rows.filter((r) => !this.#vouched(String(r["receipt"]))).map((r) => String(r["digest"]));
  }

  /** Whether a receipt of this claim carries the ID of a different one that was revoked. */
  #reusedId(claim: string): boolean {
    const found = this.#get(
      `SELECT 1 FROM links l JOIN identities i ON i.digest = l."to"
       JOIN revocations r ON r.name = i.name
       WHERE l."from" = ? AND l.kind IN (${RUNS})`,
      claim,
    );
    return found !== undefined;
  }

  #revoked(digest: string): boolean {
    return this.#get("SELECT 1 FROM revocations WHERE digest = ?", digest) !== undefined;
  }

  /** State of something that is not a claim: withdrawn, withdrawn before it came, or unknown. */
  #withdrawal(digest: string): { state: State; reasons: string[] } {
    const row = this.#get("SELECT reason FROM revocations WHERE digest = ?", digest);
    if (row === undefined) return { state: "received", reasons: ["unknown_target"] };
    const early = this.#revokedAs(digest) === UNSEEN && !this.#seen(digest);
    return early
      ? { state: "received", reasons: ["not_seen_yet"] }
      : { state: "revoked", reasons: String(row["reason"]).split(",") };
  }

  #revokedAs(digest: string): string {
    const sql = `SELECT id FROM history WHERE subject = ? AND "to" = 'revoked' ORDER BY seq DESC`;
    return String(this.#get(sql, digest)?.["id"]);
  }

  /**
   * Remembers what a submitted record is, even when the submission is refused. If the same thing
   * was withdrawn, under this seal or another, this record is withdrawn now.
   */
  #identify(record: SourceRef | Receipt, at: string): void {
    const { digest } = record;
    const identity = identityOf(record);
    if (this.#learn(digest, identity, nameOf(record), at)) return;
    if (this.#get("SELECT 1 FROM revocations WHERE identity = ?", identity) !== undefined) {
      this.#revoke(digest, "same_record_revoked", "memory", at);
    }
  }

  /** Stores what a digest is. True when that completes a revocation that came before its record. */
  #learn(digest: string, identity: string, name: string, at: string): boolean {
    this.#run("INSERT OR IGNORE INTO identities VALUES (?, ?, ?)", digest, identity, name);
    const early = "UPDATE revocations SET identity = ?, name = ? WHERE digest = ?";
    if (this.#run(`${early} AND identity IS NULL`, identity, name, digest) === 0) return false;
    const entry = { subject: digest, id: identity, from: "revoked", to: "revoked" };
    this.#log({ ...entry, reason: "arrived", by: "memory", at });
    this.#revokeSame(identity, "memory", at);
    return true;
  }

  #revokeSame(identity: string, by: string, at: string): void {
    for (const r of this.#all(
      "SELECT digest FROM identities WHERE identity = ? ORDER BY digest",
      identity,
    )) {
      this.#revoke(String(r["digest"]), "same_record_revoked", by, at);
    }
  }

  /** Whether anything here is, or points at, this digest. */
  #seen(digest: string): boolean {
    const found = this.#get(
      `SELECT 1 FROM records WHERE digest = ?1 UNION SELECT 1 FROM claims WHERE digest = ?1
       UNION SELECT 1 FROM links WHERE "to" = ?1 UNION SELECT 1 FROM derived WHERE digest = ?1
       UNION SELECT 1 FROM identities WHERE digest = ?1`,
      digest,
    );
    return found !== undefined;
  }

  /**
   * Withdraws a record, then everything built on it. Without its approval a claim is only
   * quarantined, because nothing was found wrong with the claim itself.
   */
  #revoke(digest: string, reason: string, by: string, at: string): void {
    if (this.#revoked(digest)) return;
    const what = this.#get("SELECT identity, name FROM identities WHERE digest = ?", digest);
    const identity = what === undefined ? null : String(what["identity"]);
    const builtOn = this.#builtOn(digest);
    const seen = this.#seen(digest);
    this.#run(
      `INSERT INTO revocations VALUES (
         (SELECT coalesce(max(seq), 0) + 1 FROM revocations), ?, ?, ?, ?, ?)`,
      digest,
      reason,
      at,
      identity,
      what?.["name"] ?? null,
    );
    const dependents = this.#all(
      `SELECT DISTINCT "from" AS d, kind FROM links WHERE "to" = ? AND kind IN (${RESTS_ON})`,
      digest,
    );
    const state = this.state(digest);
    if (state !== null && state.state !== "revoked") {
      this.#move(digest, "revoked", [reason], by, at);
    } else {
      this.#log({
        subject: digest,
        id: identity ?? (seen ? "record" : UNSEEN),
        from: "none",
        to: "revoked",
        reason,
        by,
        at,
      });
      this.#invalidate(digest);
    }
    this.#run("DELETE FROM records WHERE digest = ?", digest);
    for (const { d, kind } of dependents) {
      const claim = String(d);
      if (kind !== "decided_by") this.#revoke(claim, "depends_on_revoked", by, at);
      else this.#withhold([claim], "approval_withdrawn", at);
    }
    for (const claim of builtOn) this.#revoke(claim, "depends_on_revoked", by, at);
    this.#withhold(this.#unvouched(digest), "run_not_vouched_for", at);
    if (identity !== null) this.#revokeSame(identity, by, at);
  }

  revocations(): Revocation[] {
    return this.#all("SELECT * FROM revocations ORDER BY seq").map((r) => ({
      ...r,
    })) as unknown as Revocation[];
  }

  /** Quarantines claims and every claim derived from them. */
  #withhold(from: readonly string[], reason: string, at: string): string[] {
    const out: string[] = [];
    let next = [...from];
    for (let why = reason; next.length > 0; why = "depends_on_quarantined") {
      const hit = next.filter((d) =>
        ["pending", "approved", "superseded"].includes(this.state(d)?.state ?? ""),
      );
      for (const d of hit) this.#move(d, "quarantined", [why], "memory", at);
      out.push(...hit);
      next = [
        ...new Set(
          hit.flatMap((d) => [...this.#restingOn(d, "'derived_from'"), ...this.#unvouched(d)]),
        ),
      ];
    }
    return out;
  }

  #restingOn(digest: string, kinds: string): string[] {
    return this.#all(
      `SELECT DISTINCT "from" AS d FROM links JOIN claims ON claims.digest = "from"
       WHERE "to" = ? AND kind IN (${kinds}) ORDER BY d`,
      digest,
    ).map((r) => String(r["d"]));
  }

  /** Records what a source looks like now. Null means it is gone. */
  observeSource(sourceId: string, digest: string | null, at: string): string[] {
    checkTime(at);
    this.#sound();
    return this.#transaction(() => {
      const known = this.#get("SELECT digest FROM sources WHERE id = ?", sourceId);
      if (known !== undefined && known["digest"] === digest) return [];
      this.#run("INSERT OR REPLACE INTO sources VALUES (?, ?)", sourceId, digest);
      const old = this.#all(
        "SELECT digest FROM records WHERE id = ? AND schema = 'SourceRef' AND digest IS NOT ?",
        sourceId,
        digest,
      ).map((r) => String(r["digest"]));
      for (const d of old) this.#invalidate(d);
      const hit = old.flatMap((d) => this.#restingOn(d, "'evidence', 'derived_from'"));
      return this.#withhold([...new Set(hit)], "evidence_changed", at);
    });
  }

  #staleSources(claim: string): boolean {
    return (
      this.#get(
        `SELECT 1 FROM links l JOIN records r ON r.digest = l."to"
         LEFT JOIN sources s ON s.id = r.id
         WHERE l."from" = ? AND l.kind = 'evidence' AND s.digest IS NOT r.digest LIMIT 1`,
        claim,
      ) !== undefined
    );
  }

  /** Removes the searchable text and every derived value that rests on `digest`. */
  #invalidate(digest: string): void {
    this.#run("DELETE FROM search WHERE claim = ?", digest);
    const seen = new Set<string>();
    let next = [digest];
    while (next.length > 0) {
      const found = next.flatMap((d) =>
        this.#all(`SELECT "from" AS d FROM links WHERE "to" = ? AND kind = 'uses'`, d).map((r) =>
          String(r["d"]),
        ),
      );
      next = found.filter((d) => !seen.has(d));
      for (const d of next) seen.add(d);
    }
    for (const d of seen) {
      this.#run("DELETE FROM derived WHERE digest = ?", d);
      this.#run(`DELETE FROM links WHERE "from" = ? AND kind = 'uses'`, d);
    }
  }

  /**
   * Builds the next generation beside the active one, then switches in one transaction. A crash
   * in between leaves the old generation serving and the unfinished one is replaced later.
   */
  publish(at: string): Generation {
    checkTime(at);
    this.#sound();
    const manifest = this.#transaction(() => {
      this.#run(
        "DELETE FROM members WHERE generation IN (SELECT number FROM generations WHERE state = 'staged')",
      );
      this.#run("DELETE FROM generations WHERE state = 'staged'");
      const members = this.#all(
        "SELECT id, digest FROM claims WHERE state = 'approved' ORDER BY id, digest",
      ).map((r) => ({ id: String(r["id"]), digest: String(r["digest"]) }));
      const parent = this.active();
      if (parent !== null && JSON.stringify(parent.members) === JSON.stringify(members)) {
        return parent;
      }
      const last = this.#get("SELECT max(number) AS n FROM generations")?.["n"];
      const body: Omit<Generation, "digest"> = {
        schema: "memory-generation/1",
        number: Number(last ?? 0) + 1,
        parent: parent?.number ?? null,
        project: this.#options.project,
        createdAt: at,
        members,
        history: this.head(),
        revocations: this.revocations().length,
      };
      const next = { ...body, digest: structuredDigest("memory-generation/1", body) };
      this.#run(
        "INSERT INTO generations VALUES (?, 'staged', ?)",
        next.number,
        JSON.stringify(next),
      );
      for (const m of members)
        this.#run("INSERT INTO members VALUES (?, ?)", next.number, m.digest);
      return next;
    });
    if (manifest.number === this.active()?.number) return manifest;
    this.#options.onStep?.("staged");
    this.#transaction(() => {
      this.#run("UPDATE generations SET state = 'published' WHERE number = ?", manifest.number);
      this.#activate(manifest, "published", "memory", at);
    });
    return manifest;
  }

  #activate(g: Generation, reason: string, by: string, at: string): void {
    const before = this.#meta("active") ?? "none";
    this.#setMeta("active", String(g.number));
    this.#run("DELETE FROM search");
    this.#run(
      `INSERT INTO search(claim, text)
       SELECT c.digest, json_extract(r.body, '$.statement') || ' ' || c.topic
       FROM members m JOIN claims c ON c.digest = m.claim JOIN records r ON r.digest = c.digest
       WHERE m.generation = ? AND c.state IN ('approved', 'superseded') ORDER BY c.digest`,
      g.number,
    );
    this.#log({
      subject: g.digest,
      id: "generation",
      from: before,
      to: String(g.number),
      reason,
      by,
      at,
    });
  }

  active(): Generation | null {
    const n = this.#meta("active");
    return n === null ? null : this.generation(Number(n));
  }
  generation(number: number): Generation | null {
    const row = this.#get(
      "SELECT manifest FROM generations WHERE number = ? AND state = 'published'",
      number,
    );
    return row === undefined ? null : (JSON.parse(String(row["manifest"])) as Generation);
  }

  /** Serves an earlier generation again. Claims revoked or quarantined since then stay out. */
  rollback(number: number, by: string, at: string): Generation {
    checkTime(at);
    return this.#transaction(() => {
      const g = this.generation(number);
      if (g === null) throw new Error("no such generation");
      if (!this.#options.admitters.has(by)) throw new Error("not an admitter");
      this.#activate(g, "rollback", by, at);
      return g;
    });
  }

  /** The single test for whether a claim may be used. Everything that reads goes through it. */
  #inForce(use: Use, only: string | null = null): Map<string, Claim> {
    checkTime(use.at);
    this.#sound();
    const rows = this.#all(
      `SELECT c.digest, r.body FROM members m JOIN claims c ON c.digest = m.claim
       JOIN records r ON r.digest = c.digest
       WHERE m.generation = (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'active')
       AND (?1 IS NULL OR c.digest = ?1) ORDER BY c.digest`,
      only,
    );
    const out = new Map<string, Claim>();
    for (const r of rows) {
      const digest = String(r["digest"]);
      if (!this.#stands(digest, use.at)) continue;
      const ends = this.#beneath(digest);
      if (ends.length === 0 || !ends.every((s) => this.#granted(s.id, s.digest, use))) continue;
      const claim = JSON.parse(String(r["body"])) as Claim;
      out.set(digest, claim);
    }
    return out;
  }

  #granted(sourceId: string, sourceDigest: string, use: Use): boolean {
    try {
      // Compared with `true` because a port could return a promise by mistake.
      return (this.#options.grants.permits({ sourceId, sourceDigest, ...use }) as unknown) === true;
    } catch {
      return false;
    }
  }

  lessons(use: Use): Claim[] {
    return [...this.#inForce(use).values()];
  }

  /** Exact source records for an eligible claim, with the same purpose gate as retrieval. */
  evidenceFor(claimDigest: string, use: Use): SourceRef[] {
    if (!this.#inForce(use, claimDigest).has(claimDigest)) return [];
    return this.#all(
      `SELECT "to" AS digest FROM links WHERE "from" = ? AND kind = 'evidence'`,
      claimDigest,
    ).flatMap(({ digest }) => {
      const record = this.#record(String(digest));
      return record?.schema === "SourceRef" ? [record] : [];
    });
  }

  search(query: string, use: Use & { limit?: number }): Lesson[] {
    const terms = query.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
    const allowed = this.#inForce(use);
    if (terms.length === 0 || allowed.size === 0) return [];
    const generation = Number(this.#meta("active"));
    return this.#all(
      `SELECT search.claim, -bm25(search) AS score, c.topic,
         EXISTS (SELECT 1 FROM links WHERE "from" = c.digest AND kind = 'verified_by') AS rerun
       FROM search
       JOIN claims c ON c.digest = search.claim
       WHERE search MATCH ? AND search.claim IN (SELECT value FROM json_each(?))
       ORDER BY score DESC, search.claim LIMIT ?`,
      `text : (${terms.map((t) => `"${t}"`).join(" OR ")})`,
      JSON.stringify([...allowed.keys()]),
      use.limit ?? 10,
    ).flatMap((r) => {
      const claim = allowed.get(String(r["claim"]));
      return claim === undefined
        ? []
        : [
            {
              claim,
              topic: String(r["topic"]),
              rerun: Number(r["rerun"]) === 1,
              generation,
              score: Number(r["score"]),
            },
          ];
    });
  }

  /** Registers something computed from claims or sources, so it can be found and removed. */
  derive(value: Derived, use: Use): string {
    if (value.dependsOn.length === 0) throw new Error("a derived value names what it came from");
    return this.#transaction(() => {
      const inForce = this.#inForce(use);
      if (!value.dependsOn.every((d) => this.#usable(d, inForce, use))) {
        throw new Error("a dependency is not in force");
      }
      const digest = structuredDigest("memory-derived/1", {
        kind: value.kind,
        key: value.key,
        value: value.value,
        dependsOn: [...value.dependsOn].sort(),
      });
      const old = this.#get(
        "SELECT digest FROM derived WHERE kind = ? AND key = ?",
        value.kind,
        value.key,
      )?.["digest"];
      if (old === digest) return digest;
      if (typeof old === "string") {
        this.#invalidate(old);
        this.#run("DELETE FROM derived WHERE digest = ?", old);
        this.#run(`DELETE FROM links WHERE "from" = ? AND kind = 'uses'`, old);
      }
      this.#run(
        "INSERT INTO derived VALUES (?, ?, ?, ?)",
        digest,
        value.kind,
        value.key,
        value.value,
      );
      for (const d of value.dependsOn) this.#link(digest, d, "uses");
      return digest;
    });
  }

  #usable(digest: string, inForce: ReadonlyMap<string, Claim>, use: Use, depth = 0): boolean {
    if (depth > 16 || this.#revoked(digest)) return false;
    if (inForce.has(digest)) return true;
    const source = this.#get(
      `SELECT r.id FROM records r JOIN sources s ON s.id = r.id AND s.digest = r.digest
       WHERE r.digest = ? AND r.schema = 'SourceRef'`,
      digest,
    )?.["id"];
    if (typeof source === "string")
      return this.#trustedRecord(digest, use.at) && this.#granted(source, digest, use);
    if (this.#get("SELECT 1 FROM derived WHERE digest = ?", digest) === undefined) return false;
    const uses = this.#all(`SELECT "to" FROM links WHERE "from" = ? AND kind = 'uses'`, digest);
    return (
      uses.length > 0 && uses.every((r) => this.#usable(String(r["to"]), inForce, use, depth + 1))
    );
  }

  /** A derived value, only while everything beneath it is in force for this purpose. */
  derived(kind: Derived["kind"], key: string, use: Use): string | null {
    const row = this.#get(
      "SELECT digest, value FROM derived WHERE kind = ? AND key = ?",
      kind,
      key,
    );
    if (row === undefined) return null;
    return this.#usable(String(row["digest"]), this.#inForce(use), use)
      ? String(row["value"])
      : null;
  }

  /** Everything `digest` rests on, and optionally everything that rests on it. */
  trace(
    digest: string,
    direction: "evidence" | "dependents" = "evidence",
  ): {
    nodes: { digest: string; id: string; schema: string }[];
    edges: { from: string; to: string; kind: string }[];
  } {
    const seen = new Set([digest]);
    const edges: { from: string; to: string; kind: string }[] = [];
    const [here, there] = direction === "evidence" ? ["from", "to"] : ["to", "from"];
    for (const d of seen) {
      for (const r of this.#all(
        `SELECT * FROM links WHERE "${here}" = ? ORDER BY "${there}", kind`,
        d,
      )) {
        const e = { from: String(r["from"]), to: String(r["to"]), kind: String(r["kind"]) };
        edges.push(e);
        seen.add(direction === "evidence" ? e.to : e.from);
      }
    }
    const nodes = [...seen].map((d) => {
      const r = this.#get("SELECT id, schema FROM records WHERE digest = ?", d);
      const made = this.#get("SELECT kind, key FROM derived WHERE digest = ?", d);
      if (r !== undefined) return { digest: d, id: String(r["id"]), schema: String(r["schema"]) };
      if (made !== undefined)
        return { digest: d, id: String(made["key"]), schema: String(made["kind"]) };
      return { digest: d, id: "", schema: this.#revoked(d) ? "revoked" : "unavailable" };
    });
    return { nodes, edges };
  }

  history(id?: string): HistoryEntry[] {
    const rows =
      id === undefined
        ? this.#all("SELECT * FROM history ORDER BY seq")
        : this.#all("SELECT * FROM history WHERE id = ? ORDER BY seq", id);
    return rows.map((r) => ({ ...r })) as unknown as HistoryEntry[];
  }
  head(): string {
    return String(
      this.#get("SELECT digest FROM history ORDER BY seq DESC LIMIT 1")?.["digest"] ?? GENESIS,
    );
  }

  /**
   * Recomputes every digest and compares the tables with the history. It finds accidents and
   * casual edits. Somebody who can write the file can also recompute the digests, so it proves
   * nothing against them.
   */
  verify(): string[] {
    const out: string[] = [];
    let previous = GENESIS;
    for (const { digest, ...entry } of this.history()) {
      if (entry.previous !== previous) out.push(`history_gap:${entry.seq}`);
      if (structuredDigest("memory-history/1", entry) !== digest) {
        out.push(`history_changed:${entry.seq}`);
      }
      previous = digest;
    }
    // Only bodies that pass are looked into, so a damaged one is reported and never quoted.
    const records = new Map<string, EvidenceRecord>();
    for (const r of this.#all("SELECT digest, body FROM records ORDER BY digest")) {
      try {
        const record = validateRecord(JSON.parse(String(r["body"])));
        if (record.digest !== r["digest"]) throw new Error();
        records.set(record.digest, record);
      } catch {
        out.push(`record_changed:${String(r["digest"])}`);
      }
    }
    out.push(...this.#mismatches(records));
    return out;
  }

  #mismatches(records: ReadonlyMap<string, EvidenceRecord>): string[] {
    const out: string[] = [];
    const history = this.history();
    const last = new Map(history.map((h) => [h.subject, h]));
    const begun = new Map(history.flatMap((h) => (h.to === "received" ? [[h.subject, h]] : [])));
    const claims = this.#all("SELECT digest, state, decisionExpiresAt FROM claims");
    for (const c of claims) {
      const digest = String(c["digest"]);
      if (last.get(digest)?.to !== c["state"]) out.push(`state_changed:${digest}`);
      if (begun.get(digest)?.reason !== this.#terms(digest)) out.push(`terms_changed:${digest}`);
      if (c["state"] !== "approved" && c["state"] !== "superseded") continue;
      const approval = this.#get(
        `SELECT l."to" AS d FROM links l JOIN records r ON r.digest = l."to"
         WHERE l."from" = ? AND l.kind = 'decided_by'`,
        digest,
      );
      const decided = records.get(String(approval?.["d"]));
      if (
        decided?.schema !== "Decision" ||
        decided.expiresAt !== c["decisionExpiresAt"] ||
        (this.authenticated &&
          (decided.target.digest !== digest ||
            decided.kind !== "admission" ||
            decided.verdict !== "approve"))
      ) {
        out.push(`approval_changed:${digest}`);
      }
    }
    for (const h of history) {
      if (h.to === "validated" && h.reason !== this.#basis(h.subject)) {
        out.push(`links_changed:${h.subject}`);
      }
    }
    const unjoined = this.#all(
      `SELECT rerun."from" AS d FROM links rerun
       JOIN links fix ON fix."from" = rerun."from" AND fix.kind = 'fixed_by'
       JOIN links bad ON bad."from" = rerun."from" AND bad.kind = 'failed_in'
       WHERE rerun.kind = 'verified_by' AND NOT (
         EXISTS (SELECT 1 FROM links WHERE "from" = rerun."to" AND "to" = fix."to"
           AND kind = 'reruns') AND
         EXISTS (SELECT 1 FROM links WHERE "from" = fix."to" AND "to" = bad."to"
           AND kind = 'repairs')) ORDER BY d`,
    );
    for (const r of unjoined) out.push(`links_changed:${String(r["d"])}`);
    const known = new Set(claims.map((c) => String(c["digest"])));
    for (const d of begun.keys()) if (!known.has(d)) out.push(`claim_missing:${d}`);

    const revoked = new Set(this.revocations().map((r) => r.digest));
    const logged = new Set(history.flatMap((h) => (h.to === "revoked" ? [h.subject] : [])));
    for (const d of new Set([...revoked, ...logged])) {
      if (!revoked.has(d) || !logged.has(d)) out.push(`revocation_changed:${d}`);
    }
    for (const r of this.revocations()) {
      // Later entries can record refused decisions on the same digest.
      const id = this.#revokedAs(r.digest);
      if (r.identity === null ? id.startsWith("sha256:") : id !== r.identity) {
        out.push(`revocation_changed:${r.digest}`);
      }
    }
    const identities = new Map(
      this.#all("SELECT * FROM identities").map((i) => [String(i["digest"]), i]),
    );
    const differs = (digest: string, identity: string, name: string | null): boolean => {
      const i = identities.get(digest);
      return i?.["identity"] !== identity || i["name"] !== name;
    };
    for (const r of records.values()) {
      if (r.schema !== "SourceRef" && r.schema !== "Receipt") continue;
      if (differs(r.digest, identityOf(r), nameOf(r))) out.push(`identity_changed:${r.digest}`);
    }
    for (const r of this.revocations()) {
      if (r.identity !== null && differs(r.digest, r.identity, r.name)) {
        out.push(`identity_changed:${r.digest}`);
      }
    }

    const heads = new Set([GENESIS, ...history.map((h) => h.digest)]);
    for (const g of this.#all("SELECT number, manifest FROM generations ORDER BY number")) {
      const members = this.#all(
        "SELECT claim FROM members WHERE generation = ? ORDER BY claim",
        g["number"] ?? null,
      ).map((m) => m["claim"]);
      let sound = false;
      try {
        const { digest, ...body } = JSON.parse(String(g["manifest"])) as Generation;
        const listed = body.members.map((m) => m.digest).sort();
        sound =
          structuredDigest("memory-generation/1", body) === digest &&
          body.number === g["number"] &&
          JSON.stringify(members) === JSON.stringify(listed) &&
          heads.has(body.history) &&
          body.revocations <= revoked.size;
      } catch {
        // Not a manifest at all.
      }
      if (!sound) out.push(`generation_changed:${String(g["number"])}`);
    }
    const active = history.findLast((h) => h.id === "generation")?.to ?? null;
    if (active !== this.#meta("active")) out.push("active_changed");
    return out;
  }

  snapshot(): Snapshot {
    const tables = Object.fromEntries(
      TABLES.map((t) => [t, this.#all(`SELECT * FROM ${t}`).map((r) => ({ ...r }))]),
    );
    const body = { schema: "memory-snapshot/2" as const, project: this.#options.project, tables };
    return { ...body, digest: structuredDigest("memory-snapshot/2", body) };
  }

  /**
   * Rebuilds from a backup. The caller must bring the current revocation list, because the backup
   * cannot know what was withdrawn after it was made. An older list is refused. Sources may have
   * changed too, so a claim is served only after `observeSource` confirmed each one beneath it.
   */
  static restoreTrusted(
    location: string,
    options: MemoryOptions,
    snapshot: Snapshot,
    revocations: readonly Revocation[],
    at: string,
    current: () => boolean,
  ): Memory {
    if (typeof current !== "function")
      throw new ContractError("semantic_violation", "restore authority is unavailable");
    return Memory.restore(location, options, snapshot, revocations, at, current);
  }

  static restore(
    location: string,
    options: MemoryOptions,
    snapshot: Snapshot,
    revocations: readonly Revocation[],
    at: string,
    current?: () => boolean,
  ): Memory {
    const requireCurrent = () => {
      if (current !== undefined && (current() as unknown) !== true)
        throw new ContractError(
          "semantic_violation",
          "restore authority is unavailable or changed",
        );
    };
    checkTime(at);
    requireCurrent();
    const { digest, ...body } = snapshot;
    if ((snapshot.schema as string) !== "memory-snapshot/2") {
      throw new ContractError("unsupported_version", "backup has another format");
    }
    if (structuredDigest("memory-snapshot/2", body) !== digest) {
      throw new ContractError("digest_mismatch", "snapshot was changed");
    }
    if (snapshot.project !== options.project) {
      throw new ContractError("project_mismatch", "snapshot belongs to another project");
    }
    const authenticated = (snapshot.tables["meta"] ?? []).some(
      (r) => r["key"] === "authenticated" && r["value"] === "1",
    );
    if (authenticated !== (options.authority !== undefined))
      throw new ContractError(
        "semantic_violation",
        "restore needs the same evidence authority mode",
      );
    if (authenticated && typeof current !== "function")
      throw new ContractError(
        "semantic_violation",
        "authenticated restore needs a current withdrawal witness",
      );
    const listed = new Set(revocations.map((r) => r.digest));
    if (!(snapshot.tables["revocations"] ?? []).every((r) => listed.has(String(r["digest"])))) {
      throw new ContractError("semantic_violation", "revocation list is older than the snapshot");
    }
    const memory = new Memory(location, options);
    if (memory.head() !== GENESIS || memory.revocations().length > 0) {
      memory.close();
      throw new Error("restore needs an empty memory");
    }
    try {
      memory.#transaction(() => {
        for (const table of TABLES) {
          memory.#run(`DELETE FROM ${table}`);
          for (const row of snapshot.tables[table] ?? []) {
            const columns = Object.keys(row);
            if (!columns.every((c) => /^[A-Za-z]+$/.test(c))) throw new Error("bad column");
            memory.#run(
              `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")})
             VALUES (${columns.map(() => "?").join(", ")})`,
              ...Object.values(row),
            );
          }
        }
        const problems = memory.verify();
        if (problems.length > 0) throw new ContractError("digest_mismatch", "snapshot is damaged");
        for (const r of revocations) {
          const { digest: d, identity, name } = r;
          // The list can know what a digest is when the backup does not.
          if (identity !== null && name !== null) {
            memory.#learn(d, identity, name, at);
            const held = memory.#get("SELECT identity, name FROM identities WHERE digest = ?", d);
            if (held?.["identity"] !== identity || held["name"] !== name) {
              throw new ContractError(
                "digest_mismatch",
                "revocation list contradicts the snapshot",
              );
            }
          }
          memory.#revoke(d, r.reason, "restore", at);
        }
        const g = memory.active();
        if (g !== null) memory.#activate(g, "restored", "restore", at);
        memory.#run("UPDATE sources SET digest = NULL");
        requireCurrent();
      });
      return memory;
    } catch (error) {
      memory.close();
      throw error;
    }
  }
}
