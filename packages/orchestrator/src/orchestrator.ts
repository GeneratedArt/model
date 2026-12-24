import { randomUUID } from "node:crypto";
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
import { type ActionQuery, type Authorize, denyAll, refusalFor } from "./policy.ts";
import { inScope, isAllowedPath, scopesOverlap } from "./scope.ts";
import { type Change, Workspace } from "./workspace.ts";

/** How long a verifier may take unless the caller says otherwise. */
const VERIFY_MS = 1_800_000;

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
  /** The only project whose tasks and decisions are accepted. */
  readonly project: string;
  /** The repository this clone holds, as tasks name it. */
  readonly repository: string;
  readonly repositoryId: number;
  /** Asked before every action below. Denies everything when omitted. */
  readonly authorize?: Authorize;
  /** Whether writer tasks are accepted. Product repositories stay false. */
  readonly writable: boolean;
  readonly principals: readonly Principal[];
  /** Which role each specialist profile runs as. */
  readonly profiles: Readonly<Record<string, Task["role"]>>;
  readonly leaseMs: number;
  /** Longest a verification may take. Default: 30 minutes. */
  readonly verifyMs?: number;
  /** Calls back once after a delay and returns a way to cancel that. */
  readonly after?: (ms: number, callback: () => void) => () => void;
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
  /** Aborts when the time is up. The result is then no longer used. */
  signal: AbortSignal,
) => Promise<Pick<WorkResult, "outcome" | "checks">>;

type VerifierResult = Awaited<ReturnType<Verifier>> | "verifier_crashed" | "verifier_timed_out";

const isCode = (error: unknown, code: OrchestratorError["code"]) =>
  error instanceof OrchestratorError && error.code === code;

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
    epoch INTEGER PRIMARY KEY, task TEXT NOT NULL UNIQUE, commit_id TEXT NOT NULL,
    promotion TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS head (one INTEGER PRIMARY KEY CHECK (one = 1), revision TEXT NOT NULL,
    -- The time of the owner's latest decision on a revision. Empty until there is one.
    decided TEXT NOT NULL) STRICT;
`;

/** Raised with every change to the tables. State of another version is refused, not guessed at. */
const SCHEMA_VERSION = 2;

const FINAL: readonly TaskState[] = ["done", "failed", "blocked", "cancelled"];
const worktreeName = (epoch: number) => `lease-${epoch}`;

/** Workers are not trusted to keep to the type. The contract then checks each check. */
function isWorkResult(value: unknown): value is WorkResult {
  if (typeof value !== "object" || value === null) return false;
  const { outcome, reasonCode, checks } = value as Partial<Record<keyof WorkResult, unknown>>;
  const hasReason = reasonCode === null || typeof reasonCode === "string";
  return typeof outcome === "string" && hasReason && Array.isArray(checks);
}

/** A copy read once, or nothing usable. A value from a worker may run code when it is read. */
function plain(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
}

function afterDelay(ms: number, callback: () => void): () => void {
  const timer = setTimeout(callback, ms);
  return () => {
    clearTimeout(timer);
  };
}

/** Marks a new database, and refuses one that another version of this code wrote. */
function requireVersion(db: ReturnType<typeof openPrivateDatabase>): void {
  const version = db.prepare("PRAGMA user_version").get()?.["user_version"];
  const [{ n } = { n: 1 }] = db.prepare("SELECT count(*) AS n FROM sqlite_schema").all() as {
    n: number;
  }[];
  if (version === 0 && n === 0) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  else if (version !== SCHEMA_VERSION) {
    throw new OrchestratorError("unsupported_state", "this directory has another version's state");
  }
}

/** The digest a gate decision must target. */
export const gateDigest = (project: string, gate: string): Sha256 =>
  structuredDigest("gate/v1", { project, gate });

/** The digest a decision must target to accept commits that this orchestrator did not make. */
export const branchDigest = (project: string, branch: string, revision: string): Sha256 =>
  structuredDigest("branch/v1", { project, branch, revision });

/**
 * Schedules and fences local work. All state is in one SQLite file and every step is a
 * transaction, so an interrupted session continues with `recover`. It has no network or
 * push capability, and moves its branch only after an independent approval, a verification
 * of the combined result, and an owner's promotion.
 */
export class Orchestrator {
  readonly #options: OrchestratorOptions;
  readonly #lock: ReturnType<typeof openPrivateDatabase>;
  readonly #db: ReturnType<typeof openPrivateDatabase>;
  readonly #workspace: Workspace;
  readonly #drafts: DigestStore;
  readonly #principals: ReadonlyMap<string, Principal>;
  readonly #now: () => number;
  #integrating: Promise<unknown> = Promise.resolve();

  private constructor(options: OrchestratorOptions) {
    const { verifyMs = VERIFY_MS } = options;
    // A timer given more than this fires at once.
    if (!Number.isSafeInteger(verifyMs) || verifyMs < 1 || verifyMs >= 2 ** 31) {
      throw new RangeError("verifyMs is not a usable time limit");
    }
    this.#options = options;
    this.#principals = new Map(options.principals.map((p) => [p.id, p]));
    if (this.#principals.size !== options.principals.length) {
      throw new OrchestratorError("unknown_principal", "a principal is listed twice");
    }
    // Held until this process closes it or dies, so a crash cannot leave it behind.
    this.#lock = openPrivateDatabase(join(options.dir, "lock.sqlite"));
    try {
      this.#lock.exec("BEGIN EXCLUSIVE");
    } catch {
      this.#lock.close();
      throw new OrchestratorError("already_open", "another coordinator uses this directory");
    }
    let db: ReturnType<typeof openPrivateDatabase> | undefined;
    try {
      db = openPrivateDatabase(join(options.dir, "orchestrator.sqlite"));
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      requireVersion(db);
      db.exec(SCHEMA);
      this.#db = db;
      this.#workspace = new Workspace(options.gitDir, options.dir);
      this.#drafts = new DigestStore(join(options.dir, "drafts"));
      this.#now = options.now ?? Date.now;
    } catch (error) {
      db?.close();
      this.#lock.close();
      throw error;
    }
  }

  /** Opens or resumes. A second coordinator on the same directory is refused. */
  static async open(options: OrchestratorOptions): Promise<Orchestrator> {
    const self = new Orchestrator(options);
    try {
      const head = await self.#workspace.resolve(options.branch);
      self.#run("INSERT OR IGNORE INTO head VALUES (1, ?, '')", head);
      await self.recover();
      return self;
    } catch (error) {
      self.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
    this.#lock.close();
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
    const head = this.#head();
    for (const task of tasks) {
      validateRecord(task);
      const { id, subject } = task;
      if (task.project !== this.#options.project) {
        throw new OrchestratorError("invalid_task", `${id} is for another project`);
      }
      if (
        subject.repository !== this.#options.repository ||
        subject.repositoryId !== this.#options.repositoryId
      ) {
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

  /**
   * Opens a gate on an owner's approval, and closes it again on a revocation or rejection. The
   * latest decision counts. Work that already landed is not undone. Policy is asked only about
   * opening: closing takes nothing but an owner, so it also works during a halt. Closing is
   * refused with `integrating` while a patch behind the gate is being added to the branch.
   */
  decideGate(gate: string, decision: Decision): void {
    const { project } = this.#options;
    const name = gateDigest(project, gate);
    const kind = decision.verdict === "revoke" ? "revocation" : "policy";
    this.#transaction(() => {
      this.#requireDecision(decision, kind, name);
      this.#requireOwner(decision);
      const [stored] = this.#all<{ decision: string }>(
        "SELECT decision FROM gates WHERE name = ?",
        name,
      );
      if (stored !== undefined) {
        const latest = parseRecord(stored.decision) as Decision;
        // Closing wins over opening at the same instant.
        const newer =
          decision.createdAt > latest.createdAt ||
          (decision.createdAt === latest.createdAt && decision.verdict !== "approve");
        if (!newer) throw new OrchestratorError("wrong_target", "a later decision is in force");
      }
      if (decision.verdict === "abstain") return;
      if (decision.verdict !== "approve") {
        for (const row of this.#all<{ task: string }>("SELECT task FROM integrations")) {
          if (this.#task(row.task).task.gates.includes(gate)) this.#requireSettled(row.task);
        }
      } else {
        this.#requireAllowed(this.#decisionQuery("gate.decide", `gate:${gate}`, decision, null));
      }
      this.#store(decision);
      this.#run("INSERT OR REPLACE INTO gates VALUES (?, ?)", name, serializeRecord(decision));
    });
  }

  #requireOwner({ decidedBy }: Decision): void {
    if (decidedBy.role !== "owner") {
      throw new OrchestratorError("not_approved", "only an owner may decide this");
    }
  }

  // Policy

  #requireAllowed(query: ActionQuery): void {
    const refusal = refusalFor(this.#options.authorize ?? denyAll, query);
    if (refusal !== null) throw new OrchestratorError("policy_denied", refusal);
  }

  #decisionQuery(
    action: ActionQuery["action"],
    resource: string,
    { decidedBy, project, classification, policyVersion, target }: Decision,
    task: Task | null,
  ): ActionQuery {
    return {
      action,
      resource,
      principal: { id: decidedBy.id, role: decidedBy.role },
      project,
      classification,
      policyVersion,
      task: task === null ? null : { id: task.id, purpose: task.purpose },
      leaseEpoch: null,
      target: target.digest,
    };
  }

  /** Asks about the task and then about each path, so a rule on either can refuse. */
  #requireDecisionAllowed(
    action: "repo.review" | "repo.promote",
    row: SubmissionRow,
    decision: Decision,
  ): void {
    const { task } = this.#task(row.task);
    const paths = (JSON.parse(row.files) as string[]).map((file) => `path:${file}`);
    for (const resource of [`task:${task.id}`, ...paths]) {
      this.#requireAllowed(this.#decisionQuery(action, resource, decision, task));
    }
  }

  #requireWorkAllowed(
    action: "task.lease" | "repo.write",
    resources: readonly string[],
    principal: ActionQuery["principal"],
    task: Task,
    leaseEpoch: number | null,
    target: Sha256 | null = null,
  ): void {
    const { project, classification, policyVersion, id, purpose } = task;
    for (const resource of resources) {
      this.#requireAllowed({
        ...{ action, resource, principal: { id: principal.id, role: principal.role } },
        ...{ project, classification, policyVersion, task: { id, purpose } },
        ...{ leaseEpoch, target },
      });
    }
  }

  #requireDecision(decision: Decision, kind: Decision["kind"], target: Sha256): void {
    validateRecord(decision);
    const { decidedBy } = decision;
    if (this.#principals.get(decidedBy.id)?.role !== decidedBy.role) {
      throw new OrchestratorError("unknown_principal", "decider is not registered in that role");
    }
    if (decision.project !== this.#options.project) {
      throw new OrchestratorError("wrong_target", "decision is for another project");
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
    // Two tasks can propose the same edit, for other purposes and behind other gates. A decision
    // older than the other submission cannot be about it. Taking work back stays easy.
    if (decision.verdict !== "approve") return;
    const twins = this.#all(
      "SELECT 1 FROM submissions WHERE digest = ? AND task != ? AND submitted <= ?",
      row.digest,
      row.task,
      Date.parse(decision.createdAt),
    );
    if (twins.length > 0 && !decision.evidence.some((e) => this.#isReceiptOf(row, e.digest))) {
      throw new OrchestratorError(
        "wrong_target",
        "another task has the same patch, so the decision must link this one's receipt",
      );
    }
  }

  #isReceiptOf(row: SubmissionRow, digest: string): boolean {
    const [found] = this.#all<{ body: string }>(
      "SELECT body FROM records WHERE digest = ?",
      digest,
    );
    const record = found === undefined ? null : parseRecord(found.body);
    return record?.schema === "Receipt" && record.leaseEpoch === row.epoch;
  }

  #requireCurrent(decision: Decision): void {
    const now = new Date(this.#now()).toISOString();
    if (decision.createdAt > now || (decision.expiresAt !== null && decision.expiresAt <= now)) {
      throw new OrchestratorError("not_approved", "decision is not in force");
    }
  }

  #waitingFor(task: Task): string[] {
    return [
      ...task.dependsOn
        .filter((id) => this.#task(id).row.state !== "done")
        .map((id) => `dependency:${id}`),
      ...this.#closedGates(task),
    ];
  }

  #closedGates(task: Task): string[] {
    const reasons: string[] = [];
    for (const gate of task.gates) {
      const [row] = this.#all<{ decision: string }>(
        "SELECT decision FROM gates WHERE name = ?",
        gateDigest(task.project, gate),
      );
      try {
        const decision = row === undefined ? null : (parseRecord(row.decision) as Decision);
        if (decision?.verdict !== "approve") reasons.push(`gate:${gate}`);
        else this.#requireCurrent(decision);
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
    await this.#requireOwnHead();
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
      this.#requireWorkAllowed("task.lease", [`task:${taskId}`], principal, task, null);
      if (task.role === "writer") {
        const scopes = task.fileScopes.map((scope) => `path:${scope}`);
        this.#requireWorkAllowed("repo.write", scopes, principal, task, null);
      }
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
    const name = worktreeName(row.epoch);
    // The lease can be cancelled or expire while Git runs. It is then no longer ours to change.
    const isLive = () =>
      this.#all("SELECT 1 FROM leases WHERE epoch = ? AND live = 1", row.epoch).length > 0;
    let worktree: string;
    try {
      worktree = await this.#workspace.create(name, row.base);
    } catch (error) {
      this.#transaction(() => {
        if (!isLive()) return;
        this.#end(row, "incomplete", "worktree_unavailable");
        this.#retry(taskId);
      });
      throw error;
    }
    if (!isLive()) {
      this.#workspace.remove(name);
      throw new OrchestratorError("lease_not_live", taskId);
    }
    return this.#lease(row, worktree);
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

  /** Extends a live lease, but not past the task's own timeout or while a gate is closed. */
  renew(lease: Lease): Lease {
    return this.#transaction(() => {
      const row = this.#requireLive(lease);
      const { task } = this.#task(row.task);
      if (this.#closedGates(task).length > 0) {
        throw new OrchestratorError("not_ready", "a gate has closed");
      }
      const holder = { id: row.principal, role: task.role };
      this.#requireWorkAllowed("task.lease", [`task:${row.task}`], holder, task, row.epoch);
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
      this.#lapse();
      return expired;
    });
    for (const row of rows) await this.#quarantine(row, "lease_expired");
    return rows.map((row) => row.task);
  }

  /** Sends patches whose approval ran out back to review. Runs inside a transaction. */
  #lapse(): void {
    const rows = this.#all<SubmissionRow & { approval: string }>(
      "SELECT * FROM submissions WHERE status = 'approved' AND task NOT IN (SELECT task FROM integrations)",
    );
    const now = new Date(this.#now()).toISOString();
    for (const row of rows) {
      const { expiresAt } = parseRecord(row.approval) as Decision;
      const isPatch = this.#task(row.task).row.state === "approved";
      if (expiresAt === null || expiresAt > now || !isPatch) continue;
      this.#run(
        "UPDATE submissions SET status = 'submitted', approval = NULL WHERE epoch = ?",
        row.epoch,
      );
      this.#setState(row.task, "in_review");
    }
  }

  /**
   * Once an integration is recorded, the branch may move at any moment. Until that is settled
   * nothing may withdraw the task, or the withdrawal would be reported and still land.
   */
  #requireSettled(taskId: string): void {
    if (this.#all("SELECT 1 FROM integrations WHERE task = ?", taskId).length > 0) {
      throw new OrchestratorError("integrating", taskId);
    }
  }

  /** Stops a task for good. A worker still holding its lease can no longer submit. */
  async cancel(taskId: string): Promise<void> {
    const rows = this.#transaction(() => {
      const { row } = this.#task(taskId);
      if (FINAL.includes(row.state)) return [];
      this.#requireSettled(taskId);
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

  /** Removes a worktree. One that cannot be removed now is left for `recover`. */
  #discard(name: string): void {
    try {
      this.#workspace.remove(name);
    } catch {
      // The step that used it has already been recorded, so this must not fail that step.
    }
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
    this.#discard(name);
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
    reported: WorkResult,
  ): Promise<{ receipt: Receipt; submission: Submission | null }> {
    const live = this.#requireLive(lease);
    const { task } = this.#task(live.task);
    const invalid: WorkResult = { outcome: "fail", reasonCode: "invalid_result", checks: [] };
    const copy = plain(reported);
    const result = isWorkResult(copy) ? copy : invalid;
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
      } else {
        const paths = change.files.map((file) => `path:${file}`);
        const author = { id: live.principal, role: task.role };
        // Covers a result without files too, so that nothing finishes during a halt.
        this.#requireWorkAllowed("task.lease", [`task:${live.task}`], author, task, live.epoch);
        this.#requireWorkAllowed("repo.write", paths, author, task, live.epoch, change.digest);
      }
    } catch (error) {
      if (!(error instanceof OrchestratorError)) throw error;
      refusal = error;
    }
    // Work that landed in this scope since the lease began makes the draft stale already.
    // That includes commits nobody has accepted yet, which can only make it more so.
    let accepted: string;
    let stale = false;
    try {
      do {
        accepted = this.#head();
        const head = await this.#workspace.resolve(this.#options.branch);
        const landed = await this.#workspace.changedBetween(live.base, head);
        stale = task.role === "writer" && scopesOverlap(task.fileScopes, landed);
      } while (accepted !== this.#head());
    } catch (error) {
      if (!(error instanceof OrchestratorError)) throw error;
      // The lease must end either way, or its paths stay blocked.
      refusal ??= error;
    }
    const settle = (result: WorkResult) => () => {
      // The lease may have ended while Git was running.
      const row = this.#requireLive(lease);
      if (refusal?.code === "git_failed") {
        const receipt = this.#end(row, "fail", refusal.code);
        this.#retry(row.task);
        return { receipt, submission: null };
      }
      if (refusal?.code === "policy_denied") {
        // A halt or a failing policy says nothing about the work, so the task can run again.
        const receipt = this.#end(row, "incomplete", refusal.code);
        this.#setState(row.task, "pending");
        return { receipt, submission: null };
      }
      const closed = this.#closedGates(task).length > 0;
      if (refusal === null && result.outcome === "pass" && (stale || closed)) {
        const reason = closed ? "gate_closed" : "stale_base";
        const receipt = this.#end(row, "incomplete", reason, result.checks);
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
      const none = Buffer.alloc(0);
      if (task.requiresReview) {
        this.#insertSubmission(row, receipt.digest, this.#drafts.put(none), []);
      } else this.#setState(row.task, "done");
      return { receipt, submission: task.requiresReview ? this.submission(row.task) : null };
    };
    let outcome;
    try {
      outcome = this.#transaction(settle(result));
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      // Includes a claimed pass whose required checks did not all pass.
      outcome = this.#transaction(settle(invalid));
    }
    if (outcome.submission === null) await this.#quarantine(live, outcome.receipt.outcome);
    else this.#discard(name);
    if (refusal !== null) throw refusal;
    return outcome;
  }

  #insertSubmission(row: LeaseRow, digest: Sha256, diff: Sha256, files: readonly string[]): void {
    // A decision on an earlier submission may be as recent as this instant. A resubmission is
    // dated just after it, so that decision is always older.
    const previous = this.#latest(row.task)?.submitted;
    const submitted = previous === undefined ? this.#now() : Math.max(this.#now(), previous) + 1;
    this.#run(
      "INSERT INTO submissions (digest, task, author, epoch, base, diff, files, status, submitted) VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', ?)",
      digest,
      row.task,
      row.principal,
      row.epoch,
      row.base,
      diff,
      JSON.stringify(files),
      submitted,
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

  /** The exact bytes under review. Empty when the task was not a writer's. */
  readDraft(taskId: string): Uint8Array {
    const row = this.#latest(taskId);
    if (row === undefined) throw new OrchestratorError("wrong_target", "nothing was submitted");
    return this.#drafts.get(row.diff);
  }

  /** Applies an independent review. Only the latest submission of the task can be decided. */
  review(taskId: string, decision: Decision): void {
    this.#transaction(() => {
      this.#lapse();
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
      this.#requireDecisionAllowed("repo.review", row, decision);
      if (decision.verdict === "approve" && this.#closedGates(this.#task(taskId).task).length > 0) {
        throw new OrchestratorError("not_ready", "a gate has closed");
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
      // A finished task stays finished, because later work may already depend on it.
      if (row === undefined || this.#task(taskId).row.state !== "approved") {
        throw new OrchestratorError("not_approved", taskId);
      }
      this.#requireSettled(taskId);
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
   * Refuses to go on from a commit this orchestrator did not make. Anyone who can write to the
   * clone can move the branch, and that commit had no review.
   */
  async #requireOwnHead(): Promise<void> {
    for (;;) {
      const accepted = this.#head();
      const head = await this.#workspace.resolve(this.#options.branch);
      // An integration may have finished meanwhile. Then what was read is out of date.
      if (accepted !== this.#head()) continue;
      // One may also have moved the branch and not been settled yet.
      const own = this.#all("SELECT 1 FROM integrations WHERE commit_id = ?", head).length > 0;
      if (head === accepted || own) return;
      throw new OrchestratorError("branch_moved", "an owner must adopt the branch's new head");
    }
  }

  /**
   * Accepts the branch as it is now, on an owner's approval of `branchDigest` for that exact
   * revision. Submissions whose scope it touched lose their approval and go back to the queue
   * without being charged a failure. An approval works once, and only if it is no older than the
   * decision behind the current head, so it cannot return the branch to a revision that was
   * left since. Tasks whose commits are gone stay `done`.
   */
  adopt(decision: Decision): Promise<void> {
    return this.#inTurn(async () => {
      await this.#settleIntegrations();
      const { project, branch } = this.#options;
      const head = await this.#workspace.resolve(branch);
      const changed = await this.#workspace.changedBetween(this.#head(), head);
      this.#transaction(() => {
        this.#requireDecision(decision, "policy", branchDigest(project, branch, head));
        this.#requireOwner(decision);
        if (decision.verdict !== "approve") {
          throw new OrchestratorError("not_approved", "an owner must approve this revision");
        }
        if (this.#all("SELECT 1 FROM records WHERE digest = ?", decision.digest).length > 0) {
          throw new OrchestratorError("wrong_target", "this approval was already used");
        }
        if (this.#all("SELECT 1 FROM head WHERE decided > ?", decision.createdAt).length > 0) {
          throw new OrchestratorError("wrong_target", "the owner has decided something later");
        }
        this.#requireAllowed(this.#decisionQuery("branch.adopt", `branch:${head}`, decision, null));
        this.#store(decision);
        this.#invalidate(changed);
        this.#run("UPDATE head SET revision = ?, decided = ?", head, decision.createdAt);
      });
    });
  }

  /** Steps that move the accepted head run one at a time. */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#integrating.then(work);
    this.#integrating = next.catch(() => undefined);
    return next;
  }

  #invalidate(changed: readonly string[]): void {
    const rows = this.#all<SubmissionRow>(
      "SELECT * FROM submissions WHERE status IN ('submitted', 'approved')",
    );
    for (const row of rows) {
      const { task } = this.#task(row.task);
      if (task.role !== "writer") continue;
      if (!scopesOverlap(task.fileScopes, changed)) continue;
      this.#run("UPDATE submissions SET status = 'stale' WHERE epoch = ?", row.epoch);
      this.#setState(row.task, "pending");
    }
  }

  /**
   * Adds an approved patch to the branch. It needs an owner's promotion of the same digest,
   * and `verify` must pass on the combined tree, because other work may have landed since the
   * review. `verify` must not wait for `integrate`, `adopt` or `recover`: they wait for it.
   * If it throws or takes too long, the approval stays and only a receipt is added. Whoever
   * reviewed the patch cannot also promote it.
   */
  integrate(taskId: string, promotion: Decision, verify: Verifier): Promise<string> {
    return this.#inTurn(() => this.#integrate(taskId, promotion, verify));
  }

  async #integrate(taskId: string, promotion: Decision, verify: Verifier): Promise<string> {
    await this.#settleIntegrations();
    await this.#requireOwnHead();
    this.#transaction(() => {
      this.#lapse();
    });
    const approved = (): SubmissionRow => {
      const [row] = this.#all<SubmissionRow & { approval: string | null }>(
        "SELECT * FROM submissions WHERE task = ? ORDER BY epoch DESC LIMIT 1",
        taskId,
      );
      if (row?.status === "stale") throw new OrchestratorError("stale_patch", taskId);
      if (row?.status !== "approved" || row.approval === null) {
        throw new OrchestratorError("not_approved", taskId);
      }
      const approval = parseRecord(row.approval) as Decision;
      this.#requireCurrent(approval);
      if (this.#closedGates(this.#task(taskId).task).length > 0) {
        throw new OrchestratorError("not_ready", "a gate has closed");
      }
      this.#requireDecisionOn(row, promotion, "promotion");
      if (promotion.decidedBy.role !== "owner" || promotion.verdict !== "approve") {
        throw new OrchestratorError("not_approved", "an owner must promote this patch");
      }
      if (promotion.decidedBy.id === approval.decidedBy.id) {
        throw new OrchestratorError("reviewer_conflict", "the reviewer cannot also promote");
      }
      this.#requireDecisionAllowed("repo.promote", row, promotion);
      return row;
    };
    const row = approved();
    const { task } = this.#task(taskId);
    const head = this.#head();
    // Never used before: a verifier that ignored its time limit may still write to the old one.
    const name = `integrate-${row.epoch}-${randomUUID()}`;
    const path = await this.#workspace.create(name, head);
    try {
      const diff = Buffer.from(this.#drafts.get(row.diff));
      // A title may be restricted, and could imitate these trailers. History keeps only the ID.
      const message = `Apply ${taskId}\n\nTask: ${taskId}\nPatch: ${row.digest}\n`;
      let commit: string;
      try {
        commit = await this.#workspace.commitPatch(name, head, diff, message);
      } catch (error) {
        if (isCode(error, "stale_patch")) this.#reject(row, "stale");
        throw error;
      }
      const landed = (await this.#workspace.changedBetween(head, commit)).sort();
      if (JSON.stringify(landed) !== row.files) {
        this.#reject(row, "rejected");
        throw new OrchestratorError("unsafe_change", "the commit is not what was approved");
      }
      // Committed first, so nothing the checks write can enter the result.
      const started = this.#now();
      const result = await this.#verify((signal) => verify(path, task, commit, signal));
      const receipt = this.#sealVerification(row, commit, started, result);
      this.#store(receipt);
      if (typeof result === "string") {
        // Says nothing about the patch, so it can be verified again.
        throw new OrchestratorError("verification_failed", result);
      }
      if (receipt.outcome !== "pass") {
        this.#reject(row, "rejected");
        throw new OrchestratorError("verification_failed", taskId);
      }
      // Cancellation, expiry or a newer decision may have happened during the checks.
      this.#transaction(() => {
        if (approved().epoch !== row.epoch) throw new OrchestratorError("stale_patch", taskId);
        this.#run(
          "INSERT INTO integrations VALUES (?, ?, ?, ?)",
          row.epoch,
          taskId,
          commit,
          serializeRecord(promotion),
        );
      });
      let moved: unknown;
      try {
        await this.#workspace.advance(this.#options.branch, commit, head);
      } catch (error) {
        // The branch may have moved even so. Only the branch itself can tell.
        moved = error;
      }
      await this.#settleIntegrations();
      if (this.#latest(taskId)?.status !== "integrated") {
        // Neither the approval nor the promotion was used up.
        await this.#requireOwnHead();
        throw new OrchestratorError("git_failed", "the branch could not be moved", {
          cause: moved,
        });
      }
      return commit;
    } finally {
      this.#discard(name);
    }
  }

  /**
   * The verifier's result, or why there is none. Its own error may quote anything, so it is
   * neither kept nor passed on.
   */
  #verify(run: (signal: AbortSignal) => ReturnType<Verifier>): Promise<VerifierResult> {
    const { verifyMs = VERIFY_MS, after = afterDelay } = this.#options;
    const controller = new AbortController();
    return new Promise((resolve) => {
      const cancel = after(verifyMs, () => {
        resolve("verifier_timed_out");
        controller.abort();
      });
      const settle = (result: VerifierResult) => {
        cancel();
        resolve(result);
      };
      (async () => run(controller.signal))().then(
        (result) => {
          // A string is reserved for the reasons below, so it is a malformed result here.
          const usable = typeof result === "object" ? plain(result) : null;
          settle((usable ?? {}) as Exclude<VerifierResult, string>);
        },
        () => {
          settle("verifier_crashed");
        },
      );
    });
  }

  /** Passes only if at least one required check ran and all of them passed. */
  #sealVerification(
    row: SubmissionRow,
    commit: string,
    started: number,
    result: VerifierResult,
  ): Receipt {
    const { task } = this.#task(row.task);
    const usable = typeof result !== "string" && isWorkResult({ reasonCode: null, ...result });
    const checks = usable ? result.checks : [];
    const passed = usable && result.outcome === "pass" && checks.some((check) => check.required);
    const finishedAt = new Date(Math.max(this.#now(), started)).toISOString();
    const startedAt = new Date(started).toISOString();
    const [lease] = this.#all<LeaseRow>("SELECT * FROM leases WHERE epoch = ?", row.epoch);
    const seal = (
      outcome: Receipt["outcome"],
      reasonCode: string | null,
      checks: Receipt["checks"],
    ) =>
      sealRecord<"Receipt">({
        schema: "Receipt",
        schemaVersion: 1,
        id: `rcp_verify-${row.epoch}-${sha256(`${commit}/${startedAt}`).slice(7, 23)}`,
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
        subject: { ...task.subject, revision: commit },
        task: { id: task.id, digest: task.digest },
        actor: { id: "orchestrator", role: "verifier" },
        action: "verify_integration",
        outcome,
        reasonCode,
        attempt: lease?.attempt ?? 1,
        leaseEpoch: row.epoch,
        startedAt,
        finishedAt,
        patchDigest: row.digest,
        checks,
        artifacts: [],
      } satisfies Draft<Receipt>);
    if (typeof result === "string") return seal("incomplete", result, []);
    try {
      return passed ? seal("pass", null, checks) : seal("fail", "verification_failed", checks);
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      return seal("fail", "invalid_result", []);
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

  /** Completes each recorded integration if its commit is on the branch, and drops it if not. */
  async #settleIntegrations(): Promise<void> {
    for (const row of this.#all<{
      epoch: number;
      task: string;
      commit_id: string;
      promotion: string;
    }>("SELECT * FROM integrations")) {
      const { epoch, task, commit_id: commit, promotion } = row;
      const head = await this.#workspace.resolve(this.#options.branch);
      const landed = await this.#workspace.contains(head, commit);
      this.#transaction(() => {
        this.#run("DELETE FROM integrations WHERE epoch = ?", epoch);
        // The promotion is used up only now, so the owner need not repeat one that did nothing.
        if (!landed) return;
        this.#store(parseRecord(promotion));
        const [{ files } = { files: "[]" }] = this.#all<SubmissionRow>(
          "SELECT * FROM submissions WHERE epoch = ?",
          epoch,
        );
        this.#run("UPDATE submissions SET status = 'integrated' WHERE epoch = ?", epoch);
        this.#setState(task, "done");
        this.#invalidate(JSON.parse(files) as string[]);
        // Anything committed on top of it since is still for an owner to adopt.
        const { createdAt } = parseRecord(promotion);
        // The owner may have adopted something after writing the promotion. That still counts.
        this.#run("UPDATE head SET revision = ?, decided = max(decided, ?)", commit, createdAt);
      });
    }
  }

  /**
   * Continues after an interruption: completes or drops an integration that was cut short,
   * expires old leases, and quarantines worktrees that no live lease owns. Live leases are
   * left alone, because their workers may still be running. It waits for a running integration,
   * whose record would otherwise look like one that was cut short.
   */
  recover(): Promise<void> {
    return this.#inTurn(() => this.#recover());
  }

  async #recover(): Promise<void> {
    await this.#settleIntegrations();
    await this.expire();
    for (const name of this.#workspace.list()) {
      const epoch = Number(/^lease-(\d+)$/.exec(name)?.[1] ?? NaN);
      const [row] = Number.isNaN(epoch)
        ? []
        : this.#all<LeaseRow>("SELECT * FROM leases WHERE epoch = ?", epoch);
      if (row?.live === 1) continue;
      if (row !== undefined) await this.#quarantine(row, "session_interrupted");
      else if (name.startsWith("integrate-")) this.#discard(name);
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
