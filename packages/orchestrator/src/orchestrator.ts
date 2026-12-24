import { join } from "node:path";
import {
  ContractError,
  type Decision,
  type Draft,
  type EvidenceRecord,
  parseRecord,
  type Receipt,
  type Role,
  sealRecord,
  serializeRecord,
  sha256,
  type Sha256,
  structuredDigest,
  type Task,
  validateRecord,
} from "@generatedart/contracts";
import { DigestStore, openPrivateDatabase } from "@generatedart/evidence-store";
import { OrchestratorError } from "./errors.ts";
import { topologicalOrder } from "./graph.ts";
import { inScope, isAllowedPath, scopesOverlap } from "./scope.ts";
import { type Change, Workspace } from "./workspace.ts";

export type TaskState =
  "pending" | "leased" | "in_review" | "approved" | "done" | "failed" | "blocked" | "cancelled";

export interface Principal {
  readonly id: string;
  /** Exactly one. A principal that writes can never also review. */
  readonly role: Role;
  readonly profiles: readonly string[];
}

export interface OrchestratorOptions {
  /** Private directory for state, drafts and worktrees. */
  readonly dir: string;
  /** Git directory of a local clone. */
  readonly gitDir: string;
  /** Local branch that accepted work is added to. Never pushed. */
  readonly branch: string;
  /** The repository this clone holds, as tasks name it. */
  readonly repository: string;
  /** Whether writer tasks are accepted. Product repositories stay false. */
  readonly writable: boolean;
  readonly principals: readonly Principal[];
  /** Which role each specialist profile runs as. */
  readonly profiles: Readonly<Record<string, Task["role"]>>;
  readonly leaseMs: number;
  /** Wall clock in milliseconds. */
  readonly now?: () => number;
}

export interface Lease {
  readonly taskId: string;
  /** Rises with every lease ever granted. An older epoch can no longer change anything. */
  readonly epoch: number;
  readonly attempt: number;
  readonly principalId: string;
  readonly baseRevision: string;
  readonly worktree: string;
  readonly expiresAt: number;
}

export interface Submission {
  readonly digest: Sha256;
  readonly taskId: string;
  readonly author: string;
  readonly baseRevision: string;
  readonly files: readonly string[];
}

export interface WorkResult {
  readonly outcome: Receipt["outcome"];
  readonly reasonCode: string | null;
  readonly checks: Receipt["checks"];
}

export type Verifier = (
  worktree: string,
  task: Task,
  revision: string,
) => Promise<Pick<WorkResult, "outcome" | "checks">>;

interface TaskRow {
  id: string;
  body: string;
  state: TaskState;
  acquired: number;
  failures: number;
}
interface LeaseRow {
  epoch: number;
  task: string;
  principal: string;
  attempt: number;
  base: string;
  started: number;
  expires: number;
  live: number;
}
interface SubmissionRow {
  digest: Sha256;
  task: string;
  author: string;
  epoch: number;
  base: string;
  diff: Sha256;
  files: string;
  status: "submitted" | "approved" | "rejected" | "stale" | "integrated";
  submitted: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL,
    acquired INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS leases (
    epoch INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL REFERENCES tasks (id),
    principal TEXT NOT NULL, attempt INTEGER NOT NULL, base TEXT NOT NULL,
    started INTEGER NOT NULL, expires INTEGER NOT NULL, live INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_live_lease ON leases (task) WHERE live = 1;
  CREATE TABLE IF NOT EXISTS submissions (
    digest TEXT NOT NULL, task TEXT NOT NULL REFERENCES tasks (id), author TEXT NOT NULL,
    epoch INTEGER NOT NULL UNIQUE, base TEXT NOT NULL, diff TEXT NOT NULL, files TEXT NOT NULL,
    status TEXT NOT NULL, submitted INTEGER NOT NULL, approval TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS records (
    seq INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, body TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gates (name TEXT PRIMARY KEY, decision TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS quarantine (
    worktree TEXT NOT NULL, diff TEXT NOT NULL, files TEXT NOT NULL, reason TEXT NOT NULL,
    UNIQUE (worktree, diff)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS integrations (
    epoch INTEGER PRIMARY KEY, task TEXT NOT NULL, commit_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS head (one INTEGER PRIMARY KEY CHECK (one = 1), revision TEXT NOT NULL) STRICT;
`;

const FINAL: readonly TaskState[] = ["done", "failed", "blocked", "cancelled"];
const worktreeName = (epoch: number) => `lease-${epoch}`;

/** The digest a gate decision must target. */
export const gateDigest = (project: string, gate: string): Sha256 =>
  structuredDigest("gate/v1", { project, gate });

/**
 * Schedules and fences local work. All state is in one SQLite file and every step is a
 * transaction, so an interrupted session continues with `recover`. It has no network or
 * push capability, and moves its branch only after an independent approval, a verification
 * of the combined result, and an owner's promotion.
 */
export class Orchestrator {
  readonly #options: OrchestratorOptions;
  readonly #db: ReturnType<typeof openPrivateDatabase>;
  readonly #workspace: Workspace;
  readonly #drafts: DigestStore;
  readonly #principals: ReadonlyMap<string, Principal>;
  readonly #now: () => number;
  #integrating: Promise<unknown> = Promise.resolve();

  private constructor(options: OrchestratorOptions) {
    this.#options = options;
    this.#principals = new Map(options.principals.map((p) => [p.id, p]));
    if (this.#principals.size !== options.principals.length) {
      throw new OrchestratorError("unknown_principal", "a principal is listed twice");
    }
    this.#db = openPrivateDatabase(join(options.dir, "orchestrator.sqlite"));
    this.#db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    this.#db.exec(SCHEMA);
    this.#workspace = new Workspace(options.gitDir, join(options.dir, "worktrees"));
    this.#drafts = new DigestStore(join(options.dir, "drafts"));
    this.#now = options.now ?? Date.now;
  }

  /** Opens or resumes. One coordinator process at a time. */
  static async open(options: OrchestratorOptions): Promise<Orchestrator> {
    const self = new Orchestrator(options);
    const head = await self.#workspace.resolve(`refs/heads/${options.branch}`);
    self.#db.prepare("INSERT OR IGNORE INTO head VALUES (1, ?)").run(head);
    await self.recover();
    return self;
  }

  close(): void {
    this.#db.close();
  }

  // Storage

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

  #all<Row>(sql: string, ...values: (string | number)[]): Row[] {
    return this.#db.prepare(sql).all(...values) as Row[];
  }

  #run(sql: string, ...values: (string | number)[]): void {
    this.#db.prepare(sql).run(...values);
  }

  #task(id: string): { row: TaskRow; task: Task } {
    const [row] = this.#all<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
    if (row === undefined) throw new OrchestratorError("invalid_task", "task is not registered");
    return { row, task: parseRecord(row.body) as Task };
  }

  #setState(id: string, state: TaskState): void {
    this.#run("UPDATE tasks SET state = ? WHERE id = ?", state, id);
  }

  #store(record: EvidenceRecord): void {
    this.#run(
      "INSERT OR IGNORE INTO records (digest, body) VALUES (?, ?)",
      record.digest,
      serializeRecord(record),
    );
  }

  #head(): string {
    return this.#all<{ revision: string }>("SELECT revision FROM head")[0]?.revision ?? "";
  }

  // Tasks and gates

  /** Registers tasks together. Nothing is stored unless the whole graph is valid. */
  async addTasks(tasks: readonly Task[]): Promise<void> {
    const head = await this.#workspace.resolve(`refs/heads/${this.#options.branch}`);
    for (const task of tasks) {
      validateRecord(task);
      const { id, subject } = task;
      if (subject.repository !== this.#options.repository) {
        throw new OrchestratorError("invalid_task", `${id} is for another repository`);
      }
      if (!(await this.#workspace.contains(head, subject.revision))) {
        throw new OrchestratorError("invalid_task", `${id} has a base that is not on the branch`);
      }
    }
    this.#transaction(() => {
      for (const task of tasks) {
        const { id, profile, role } = task;
        if (this.#options.profiles[profile] !== role) {
          throw new OrchestratorError(
            "profile_mismatch",
            `${id} does not match its profile's role`,
          );
        }
        if (role === "writer" && !this.#options.writable) {
          throw new OrchestratorError("repository_not_writable", id);
        }
        if (!task.fileScopes.every((scope) => isAllowedPath(scope.replace(/\/$/, "")))) {
          throw new OrchestratorError("invalid_task", `${id} has a scope inside Git metadata`);
        }
        const [existing] = this.#all<TaskRow>("SELECT * FROM tasks WHERE id = ?", id);
        if (existing === undefined) {
          this.#run(
            "INSERT INTO tasks (id, body, state) VALUES (?, ?, 'pending')",
            id,
            serializeRecord(task),
          );
        } else if (existing.body !== serializeRecord(task)) {
          // Scope, tools and limits are part of the record, so they cannot change in place.
          throw new OrchestratorError("invalid_task", `${id} is registered with other content`);
        }
      }
      topologicalOrder(
        new Map(
          this.#all<TaskRow>("SELECT * FROM tasks").map((row) => [
            row.id,
            (parseRecord(row.body) as Task).dependsOn,
          ]),
        ),
      );
    });
  }

  /** Records an owner's decision to open a gate. */
  openGate(project: string, gate: string, decision: Decision): void {
    this.#requireDecision(decision, "policy", gateDigest(project, gate));
    if (decision.decidedBy.role !== "owner" || decision.verdict !== "approve") {
      throw new OrchestratorError("not_approved", "an owner must approve a gate");
    }
    this.#transaction(() => {
      this.#store(decision);
      this.#run(
        "INSERT OR REPLACE INTO gates VALUES (?, ?)",
        gateDigest(project, gate),
        serializeRecord(decision),
      );
    });
  }

  #requireDecision(decision: Decision, kind: Decision["kind"], target: Sha256): void {
    validateRecord(decision);
    const { decidedBy } = decision;
    if (this.#principals.get(decidedBy.id)?.role !== decidedBy.role) {
      throw new OrchestratorError("unknown_principal", "decider is not registered in that role");
    }
    if (decision.kind !== kind || decision.target.digest !== target) {
      throw new OrchestratorError("wrong_target", `expected a ${kind} decision on this digest`);
    }
    this.#requireCurrent(decision);
  }

  /**
   * Resubmitting identical work gives an identical digest. A decision on the earlier
   * submission must not carry over to the later one.
   */
  #requireDecisionOn(row: SubmissionRow, decision: Decision, kind: Decision["kind"]): void {
    this.#requireDecision(decision, kind, row.digest);
    if (decision.target.authoredBy !== row.author) {
      throw new OrchestratorError("wrong_target", "decision names another author");
    }
    const [used] = this.#all("SELECT 1 FROM records WHERE digest = ?", decision.digest);
    if (used !== undefined || Date.parse(decision.createdAt) < row.submitted) {
      throw new OrchestratorError("wrong_target", "decision is on an earlier submission");
    }
  }

  #requireCurrent(decision: Decision): void {
    const now = new Date(this.#now()).toISOString();
    if (decision.createdAt > now || (decision.expiresAt !== null && decision.expiresAt <= now)) {
      throw new OrchestratorError("not_approved", "decision is not in force");
    }
  }

  #waitingFor(task: Task): string[] {
    const reasons = task.dependsOn
      .filter((id) => this.#task(id).row.state !== "done")
      .map((id) => `dependency:${id}`);
    for (const gate of task.gates) {
      const [row] = this.#all<{ decision: string }>(
        "SELECT decision FROM gates WHERE name = ?",
        gateDigest(task.project, gate),
      );
      try {
        if (row === undefined) reasons.push(`gate:${gate}`);
        else this.#requireCurrent(parseRecord(row.decision) as Decision);
      } catch {
        reasons.push(`gate:${gate}`);
      }
    }
    return reasons;
  }

  status(): { id: string; state: TaskState; failures: number; waitingFor: string[] }[] {
    return this.#all<TaskRow>("SELECT * FROM tasks ORDER BY id").map((row) => ({
      id: row.id,
      state: row.state,
      failures: row.failures,
      waitingFor: row.state === "pending" ? this.#waitingFor(parseRecord(row.body) as Task) : [],
    }));
  }

  /** Pending tasks whose dependencies are done and gates are open. */
  ready(): Task[] {
    return this.#all<TaskRow>("SELECT * FROM tasks WHERE state = 'pending' ORDER BY rowid")
      .map((row) => parseRecord(row.body) as Task)
      .filter((task) => this.#waitingFor(task).length === 0);
  }

  /** Whether some live writer holds an overlapping path. */
  isContended(task: Task): boolean {
    return (
      task.role === "writer" &&
      this.#liveWriters().some((other) => scopesOverlap(other.fileScopes, task.fileScopes))
    );
  }

  #liveWriters(): Task[] {
    return this.#all<{ body: string }>(
      "SELECT t.body FROM leases l JOIN tasks t ON t.id = l.task WHERE l.live = 1",
    )
      .map((row) => parseRecord(row.body) as Task)
      .filter((task) => task.role === "writer");
  }

  // Leases

  /** Grants a fenced lease and a clean worktree at the current head. */
  async acquire(taskId: string, principalId: string): Promise<Lease> {
    await this.expire();
    await this.refresh();
    const row = this.#transaction(() => {
      const principal = this.#principals.get(principalId);
      if (principal === undefined)
        throw new OrchestratorError("unknown_principal", "not registered");
      const { row: current, task } = this.#task(taskId);
      if (principal.role !== task.role || !principal.profiles.includes(task.profile)) {
        throw new OrchestratorError("role_mismatch", `${principalId} cannot take ${taskId}`);
      }
      if (current.state !== "pending" || this.#waitingFor(task).length > 0) {
        throw new OrchestratorError("not_ready", taskId);
      }
      if (this.isContended(task)) throw new OrchestratorError("scope_conflict", taskId);
      const now = this.#now();
      const attempt = current.acquired + 1;
      this.#run("UPDATE tasks SET state = 'leased', acquired = ? WHERE id = ?", attempt, taskId);
      this.#run(
        "INSERT INTO leases (task, principal, attempt, base, started, expires, live) VALUES (?, ?, ?, ?, ?, ?, 1)",
        taskId,
        principalId,
        attempt,
        this.#head(),
        now,
        now + Math.min(this.#options.leaseMs, task.limits.timeoutMs),
      );
      return this.#all<LeaseRow>("SELECT * FROM leases ORDER BY epoch DESC LIMIT 1")[0];
    });
    if (row === undefined) throw new OrchestratorError("lease_not_live", taskId);
    try {
      const worktree = await this.#workspace.create(worktreeName(row.epoch), row.base);
      return this.#lease(row, worktree);
    } catch (error) {
      this.#transaction(() => {
        this.#end(row, "incomplete", "worktree_unavailable");
        this.#retry(taskId);
      });
      throw error;
    }
  }

  #lease(row: LeaseRow, worktree = this.#workspace.path(worktreeName(row.epoch))): Lease {
    return {
      taskId: row.task,
      epoch: row.epoch,
      attempt: row.attempt,
      principalId: row.principal,
      baseRevision: row.base,
      worktree,
      expiresAt: row.expires,
    };
  }

  #requireLive(lease: Pick<Lease, "taskId" | "epoch" | "principalId">): LeaseRow {
    const [row] = this.#all<LeaseRow>(
      "SELECT * FROM leases WHERE epoch = ? AND task = ? AND principal = ? AND live = 1 AND expires > ?",
      lease.epoch,
      lease.taskId,
      lease.principalId,
      this.#now(),
    );
    if (row === undefined) throw new OrchestratorError("lease_not_live", lease.taskId);
    return row;
  }

  /** Extends a live lease, but never past the task's own timeout. */
  renew(lease: Lease): Lease {
    return this.#transaction(() => {
      const row = this.#requireLive(lease);
      const { task } = this.#task(row.task);
      const expires = Math.min(
        this.#now() + this.#options.leaseMs,
        row.started + task.limits.timeoutMs,
      );
      this.#run("UPDATE leases SET expires = ? WHERE epoch = ?", expires, row.epoch);
      return this.#lease({ ...row, expires });
    });
  }

  /** Gives a lease back because the session is stopping. It is not charged as a failure. */
  async release(lease: Lease): Promise<Receipt> {
    const { row, receipt } = this.#transaction(() => {
      const row = this.#requireLive(lease);
      this.#setState(row.task, "pending");
      return { row, receipt: this.#end(row, "cancelled", "session_stopped") };
    });
    await this.#quarantine(row, "session_stopped");
    return receipt;
  }

  /** Ends a lease and records what happened. Runs inside a transaction. */
  #end(
    row: LeaseRow,
    outcome: Receipt["outcome"],
    reasonCode: string | null,
    checks: Receipt["checks"] = [],
    patchDigest: Sha256 | null = null,
  ): Receipt {
    this.#run("UPDATE leases SET live = 0 WHERE epoch = ?", row.epoch);
    const { task } = this.#task(row.task);
    const finishedAt = new Date(Math.max(this.#now(), row.started)).toISOString();
    const receipt = sealRecord<"Receipt">({
      schema: "Receipt",
      schemaVersion: 1,
      id: `rcp_lease-${row.epoch}-${sha256(row.task).slice(7, 23)}`,
      project: task.project,
      classification: task.classification,
      policyVersion: task.policyVersion,
      createdAt: finishedAt,
      provenance: {
        producer: "orchestrator",
        method: "deterministic",
        evidenceClass: task.provenance.evidenceClass,
        derivedFrom: [task.digest],
      },
      subject: { ...task.subject, revision: row.base },
      task: { id: task.id, digest: task.digest },
      actor: { id: row.principal, role: task.role },
      action: task.role === "writer" ? "propose_patch" : "run_task",
      outcome,
      reasonCode,
      attempt: row.attempt,
      leaseEpoch: row.epoch,
      startedAt: new Date(row.started).toISOString(),
      finishedAt,
      patchDigest,
      checks,
      artifacts: [],
    } satisfies Draft<Receipt>);
    this.#store(receipt);
    return receipt;
  }

  /** Charges a failure, then returns the task to the queue or fails it. */
  #retry(taskId: string): void {
    this.#run("UPDATE tasks SET failures = failures + 1 WHERE id = ?", taskId);
    const { row, task } = this.#task(taskId);
    this.#setState(taskId, row.failures < task.limits.maxAttempts ? "pending" : "failed");
  }

  /** Ends leases that ran out and quarantines their drafts. Returns the affected tasks. */
  async expire(): Promise<string[]> {
    const rows = this.#transaction(() => {
      const expired = this.#all<LeaseRow>(
        "SELECT * FROM leases WHERE live = 1 AND expires <= ?",
        this.#now(),
      );
      for (const row of expired) {
        this.#end(row, "timeout", "lease_expired");
        this.#retry(row.task);
      }
      return expired;
    });
    for (const row of rows) await this.#quarantine(row, "lease_expired");
    return rows.map((row) => row.task);
  }

  /** Stops a task for good. A worker still holding its lease can no longer submit. */
  async cancel(taskId: string): Promise<void> {
    const rows = this.#transaction(() => {
      const { row } = this.#task(taskId);
      if (FINAL.includes(row.state)) return [];
      this.#setState(taskId, "cancelled");
      this.#run(
        "UPDATE submissions SET status = 'stale' WHERE task = ? AND status IN ('submitted', 'approved')",
        taskId,
      );
      const live = this.#all<LeaseRow>("SELECT * FROM leases WHERE task = ? AND live = 1", taskId);
      for (const lease of live) this.#end(lease, "cancelled", "task_cancelled");
      return live;
    });
    for (const row of rows) await this.#quarantine(row, "task_cancelled");
  }

  /**
   * Keeps a draft that will not be used, then removes its worktree. If the draft cannot be
   * read safely, the directory stays for a person to inspect.
   */
  async #quarantine(row: LeaseRow, reason: string): Promise<void> {
    const name = worktreeName(row.epoch);
    if (!this.#workspace.list().includes(name)) return;
    let change: Change;
    try {
      change = await this.#workspace.collect(name, row.base);
    } catch {
      return;
    }
    // A cancelled worker may still be writing. The directory then stays for `recover`.
    const remove = () => this.#workspace.remove(name).catch(() => undefined);
    if (change.files.length > 0) {
      const diff = this.#drafts.put(change.diff);
      this.#run(
        "INSERT OR IGNORE INTO quarantine VALUES (?, ?, ?, ?)",
        name,
        diff,
        JSON.stringify(change.files),
        reason,
      );
    }
    await remove();
  }

  quarantined(): { worktree: string; diff: Sha256; files: string[]; reason: string }[] {
    return this.#all<{ worktree: string; diff: Sha256; files: string; reason: string }>(
      "SELECT * FROM quarantine ORDER BY rowid",
    ).map((row) => ({ ...row, files: JSON.parse(row.files) as string[] }));
  }

  // Results

  /**
   * Ends a lease with a worker's result. A writer's passing result becomes a submission for
   * review, computed here from the worktree. The worker's own account of it is not used.
   */
  async submit(
    lease: Lease,
    result: WorkResult,
  ): Promise<{ receipt: Receipt; submission: Submission | null }> {
    const live = this.#requireLive(lease);
    const { task } = this.#task(live.task);
    const name = worktreeName(live.epoch);
    let change: Change | null = null;
    let refusal: OrchestratorError | null = null;
    try {
      change = await this.#workspace.collect(name, live.base);
      const outside = change.files.find((file) => !inScope(task.fileScopes, file));
      if (task.role !== "writer" && change.files.length > 0) {
        refusal = new OrchestratorError("out_of_scope", `${task.role} changed files`);
      } else if (outside !== undefined) {
        refusal = new OrchestratorError("out_of_scope", outside);
      } else if (task.role === "writer" && result.outcome === "pass" && change.files.length === 0) {
        refusal = new OrchestratorError("empty_change", "nothing was changed");
      }
    } catch (error) {
      if (!(error instanceof OrchestratorError)) throw error;
      refusal = error;
    }
    // Work that landed in this scope since the lease began makes the draft stale already.
    let head: string;
    let stale: boolean;
    do {
      await this.refresh();
      head = this.#head();
      const landed = await this.#workspace.changedBetween(live.base, head);
      stale = task.role === "writer" && scopesOverlap(task.fileScopes, landed);
    } while (head !== this.#head());
    const settle = (result: WorkResult) => () => {
      // The lease may have ended while Git was running.
      const row = this.#requireLive(lease);
      if (refusal?.code === "git_failed") {
        const receipt = this.#end(row, "fail", refusal.code);
        this.#retry(row.task);
        return { receipt, submission: null };
      }
      if (refusal === null && result.outcome === "pass" && stale) {
        const receipt = this.#end(row, "incomplete", "stale_base", result.checks);
        this.#setState(row.task, "pending");
        return { receipt, submission: null };
      }
      if (refusal !== null) {
        const receipt = this.#end(row, "denied", refusal.code);
        this.#setState(row.task, "failed");
        return { receipt, submission: null };
      }
      if (result.outcome !== "pass") {
        const reason = result.reasonCode ?? "unspecified";
        const receipt = this.#end(row, result.outcome, reason, result.checks);
        if (result.outcome === "blocked" || result.outcome === "denied") {
          this.#setState(row.task, "blocked");
        } else this.#retry(row.task);
        return { receipt, submission: null };
      }
      if (task.role === "writer" && change !== null) {
        const receipt = this.#end(row, "pass", null, result.checks, change.digest);
        this.#insertSubmission(row, change.digest, this.#drafts.put(change.diff), change.files);
        return { receipt, submission: this.submission(row.task) };
      }
      const receipt = this.#end(row, "pass", null, result.checks);
      if (task.requiresReview) this.#insertSubmission(row, receipt.digest, sha256(""), []);
      else this.#setState(row.task, "done");
      return { receipt, submission: task.requiresReview ? this.submission(row.task) : null };
    };
    let outcome;
    try {
      outcome = this.#transaction(settle(result));
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      // Includes a claimed pass whose required checks did not all pass.
      const invalid = { outcome: "fail" as const, reasonCode: "invalid_result", checks: [] };
      outcome = this.#transaction(settle(invalid));
    }
    if (outcome.submission === null) await this.#quarantine(live, outcome.receipt.outcome);
    else await this.#workspace.remove(name);
    if (refusal !== null) throw refusal;
    return outcome;
  }

  #insertSubmission(row: LeaseRow, digest: Sha256, diff: Sha256, files: readonly string[]): void {
    this.#run(
      "INSERT INTO submissions (digest, task, author, epoch, base, diff, files, status, submitted) VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', ?)",
      digest,
      row.task,
      row.principal,
      row.epoch,
      row.base,
      diff,
      JSON.stringify(files),
      this.#now(),
    );
    this.#setState(row.task, "in_review");
  }

  #latest(taskId: string): SubmissionRow | undefined {
    return this.#all<SubmissionRow>(
      "SELECT * FROM submissions WHERE task = ? ORDER BY epoch DESC LIMIT 1",
      taskId,
    )[0];
  }

  /** The submission a reviewer should look at, or null. */
  submission(taskId: string): Submission | null {
    const row = this.#latest(taskId);
    if (row === undefined || (row.status !== "submitted" && row.status !== "approved")) return null;
    return {
      digest: row.digest,
      taskId: row.task,
      author: row.author,
      baseRevision: row.base,
      files: JSON.parse(row.files) as string[],
    };
  }

  /** The exact bytes under review. */
  readDraft(taskId: string): Uint8Array {
    const row = this.#latest(taskId);
    if (row === undefined) throw new OrchestratorError("wrong_target", "nothing was submitted");
    return this.#drafts.get(row.diff);
  }

  /** Applies an independent review. Only the latest submission of the task can be decided. */
  review(taskId: string, decision: Decision): void {
    this.#transaction(() => {
      const row = this.#latest(taskId);
      if (row === undefined) throw new OrchestratorError("wrong_target", "nothing was submitted");
      this.#requireDecisionOn(row, decision, "review");
      if (row.status !== "submitted") {
        throw new OrchestratorError("stale_patch", `submission is ${row.status}`);
      }
      const workedOn = this.#all<{ principal: string }>(
        "SELECT principal FROM leases WHERE task = ?",
        taskId,
      ).map((lease) => lease.principal);
      if (workedOn.includes(decision.decidedBy.id)) {
        throw new OrchestratorError("reviewer_conflict", "reviewer worked on this task");
      }
      if (!["verifier", "owner"].includes(decision.decidedBy.role)) {
        throw new OrchestratorError("role_mismatch", "only a verifier or owner reviews");
      }
      this.#store(decision);
      switch (decision.verdict) {
        case "approve": {
          this.#run(
            "UPDATE submissions SET status = 'approved', approval = ? WHERE epoch = ?",
            serializeRecord(decision),
            row.epoch,
          );
          // Only a patch needs integrating. A reviewed result is finished.
          this.#setState(taskId, this.#task(taskId).task.role === "writer" ? "approved" : "done");
          break;
        }
        case "reject":
        case "quarantine":
          this.#run("UPDATE submissions SET status = 'rejected' WHERE epoch = ?", row.epoch);
          if (decision.verdict === "reject") this.#retry(taskId);
          else this.#setState(taskId, "failed");
          break;
        case "abstain":
        case "revoke":
          break;
      }
    });
  }

  /** Withdraws an approval before integration. The task returns to the queue. */
  revoke(taskId: string, decision: Decision): void {
    this.#transaction(() => {
      const row = this.#latest(taskId);
      if (row?.status !== "approved") throw new OrchestratorError("not_approved", taskId);
      this.#requireDecisionOn(row, decision, "revocation");
      if (!["verifier", "owner"].includes(decision.decidedBy.role)) {
        throw new OrchestratorError("role_mismatch", "only a verifier or owner revokes");
      }
      this.#store(decision);
      this.#run("UPDATE submissions SET status = 'stale' WHERE epoch = ?", row.epoch);
      this.#setState(taskId, "pending");
    });
  }

  // Integration

  /**
   * Notices commits made on the branch by anyone. Submissions whose scope they touched lose
   * their approval and go back to the queue without being charged a failure.
   */
  async refresh(): Promise<void> {
    const seen = this.#head();
    const head = await this.#workspace.resolve(`refs/heads/${this.#options.branch}`);
    if (head === seen) return;
    const changed = await this.#workspace.changedBetween(seen, head);
    this.#transaction(() => {
      this.#invalidate(changed);
      this.#run("UPDATE head SET revision = ?", head);
    });
  }

  #invalidate(changed: readonly string[], except?: string): void {
    const rows = this.#all<SubmissionRow>(
      "SELECT * FROM submissions WHERE status IN ('submitted', 'approved')",
    );
    for (const row of rows) {
      const { task } = this.#task(row.task);
      if (row.task === except || task.role !== "writer") continue;
      if (!scopesOverlap(task.fileScopes, changed)) continue;
      this.#run("UPDATE submissions SET status = 'stale' WHERE epoch = ?", row.epoch);
      this.#setState(row.task, "pending");
    }
  }

  /**
   * Adds an approved patch to the branch. It needs an owner's promotion of the same digest,
   * and `verify` must pass on the combined tree, because other work may have landed since the
   * review. Integrations run one at a time.
   */
  integrate(taskId: string, promotion: Decision, verify: Verifier): Promise<string> {
    const next = this.#integrating.then(() => this.#integrate(taskId, promotion, verify));
    this.#integrating = next.catch(() => undefined);
    return next;
  }

  async #integrate(taskId: string, promotion: Decision, verify: Verifier): Promise<string> {
    await this.refresh();
    const approved = (): SubmissionRow => {
      const [row] = this.#all<SubmissionRow & { approval: string | null }>(
        "SELECT * FROM submissions WHERE task = ? ORDER BY epoch DESC LIMIT 1",
        taskId,
      );
      if (row?.status === "stale") throw new OrchestratorError("stale_patch", taskId);
      if (row?.status !== "approved" || row.approval === null) {
        throw new OrchestratorError("not_approved", taskId);
      }
      this.#requireCurrent(parseRecord(row.approval) as Decision);
      this.#requireDecisionOn(row, promotion, "promotion");
      if (promotion.decidedBy.role !== "owner" || promotion.verdict !== "approve") {
        throw new OrchestratorError("not_approved", "an owner must promote this patch");
      }
      return row;
    };
    const row = approved();
    const { task } = this.#task(taskId);
    const head = this.#head();
    const name = `integrate-${row.epoch}`;
    await this.#workspace.remove(name);
    const path = await this.#workspace.create(name, head);
    try {
      const diff = Buffer.from(this.#drafts.get(row.diff));
      const message = `${task.title}\n\nTask: ${taskId}\nPatch: ${row.digest}\n`;
      let commit: string;
      try {
        commit = await this.#workspace.commitPatch(name, head, diff, message);
      } catch {
        this.#reject(row, "stale");
        throw new OrchestratorError("stale_patch", "patch no longer applies");
      }
      // Committed first, so nothing the checks write can enter the result.
      const { outcome, checks } = await verify(path, task, commit);
      if (outcome !== "pass" || checks.some((c) => c.required && c.outcome !== "pass")) {
        this.#reject(row, "rejected");
        throw new OrchestratorError("verification_failed", taskId);
      }
      // Cancellation, expiry or a newer decision may have happened during the checks.
      this.#transaction(() => {
        if (approved().epoch !== row.epoch) throw new OrchestratorError("stale_patch", taskId);
        this.#store(promotion);
        this.#run(
          "INSERT OR REPLACE INTO integrations VALUES (?, ?, ?)",
          row.epoch,
          taskId,
          commit,
        );
      });
      try {
        await this.#workspace.advance(this.#options.branch, commit, head);
      } catch {
        this.#run("DELETE FROM integrations WHERE epoch = ?", row.epoch);
        throw new OrchestratorError("stale_patch", "branch moved during integration");
      }
      this.#finishIntegration(row.epoch, taskId, commit);
      return commit;
    } finally {
      await this.#workspace.remove(name);
    }
  }

  #reject(row: SubmissionRow, status: "stale" | "rejected"): void {
    this.#transaction(() => {
      const [current] = this.#all<SubmissionRow>(
        "SELECT * FROM submissions WHERE epoch = ? AND status = 'approved'",
        row.epoch,
      );
      if (current === undefined) return;
      this.#run("UPDATE submissions SET status = ? WHERE epoch = ?", status, row.epoch);
      if (status === "stale") this.#setState(row.task, "pending");
      else this.#retry(row.task);
    });
  }

  #finishIntegration(epoch: number, taskId: string, commit: string): void {
    this.#transaction(() => {
      const [row] = this.#all<SubmissionRow>("SELECT * FROM submissions WHERE epoch = ?", epoch);
      this.#run("UPDATE submissions SET status = 'integrated' WHERE epoch = ?", epoch);
      this.#setState(taskId, "done");
      this.#invalidate(JSON.parse(row?.files ?? "[]") as string[], taskId);
      this.#run("UPDATE head SET revision = ?", commit);
      this.#run("DELETE FROM integrations WHERE epoch = ?", epoch);
    });
  }

  /**
   * Continues after an interruption: completes or drops an integration that was cut short,
   * expires old leases, and quarantines worktrees that no live lease owns. Live leases are
   * left alone, because their workers may still be running.
   */
  async recover(): Promise<void> {
    const pending = this.#all<{ epoch: number; task: string; commit_id: string }>(
      "SELECT * FROM integrations",
    );
    for (const { epoch, task, commit_id: commit } of pending) {
      const head = await this.#workspace.resolve(`refs/heads/${this.#options.branch}`);
      if (await this.#workspace.contains(head, commit)) {
        this.#finishIntegration(epoch, task, commit);
      } else this.#run("DELETE FROM integrations WHERE epoch = ?", epoch);
    }
    await this.refresh();
    await this.expire();
    for (const name of this.#workspace.list()) {
      const epoch = Number(/^lease-(\d+)$/.exec(name)?.[1] ?? NaN);
      const [row] = Number.isNaN(epoch)
        ? []
        : this.#all<LeaseRow>("SELECT * FROM leases WHERE epoch = ?", epoch);
      if (row?.live === 1) continue;
      if (row !== undefined) await this.#quarantine(row, "session_interrupted");
      else if (name.startsWith("integrate-")) await this.#workspace.remove(name);
    }
  }

  /** Live leases, for a restarted coordinator to resume or wait out. */
  liveLeases(): Lease[] {
    return this.#all<LeaseRow>("SELECT * FROM leases WHERE live = 1 ORDER BY epoch").map((row) =>
      this.#lease(row),
    );
  }

  /** Every task, receipt and decision as sealed records, for the evidence log. */
  exportRecords(): EvidenceRecord[] {
    return [
      ...this.#all<{ body: string }>("SELECT body FROM tasks ORDER BY rowid"),
      ...this.#all<{ body: string }>("SELECT body FROM records ORDER BY seq"),
    ].map((row) => parseRecord(row.body));
  }
}
