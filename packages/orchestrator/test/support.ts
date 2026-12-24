import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Decision,
  type Draft,
  parseJsonl,
  sealRecord,
  type Sha256,
  type Task,
} from "@generatedart/contracts";
import {
  type Authorize,
  branchDigest,
  type Lease,
  Orchestrator,
  OrchestratorError,
  type Principal,
  type WorkResult,
} from "../src/index.ts";

const golden = parseJsonl(
  readFileSync(new URL("../../contracts/fixtures/valid/golden.jsonl", import.meta.url)),
);
const goldenTask = golden.find((r) => r.schema === "Task")!;
const goldenDecision = golden.find((r) => r.schema === "Decision")!;

export const PASS: WorkResult = { outcome: "pass", reasonCode: null, checks: [] };
/** What a verifier returns when its one required check passed. */
export const verified = () =>
  Promise.resolve({
    outcome: "pass" as const,
    checks: [{ id: "tests", required: true, outcome: "pass" as const }],
  });
export const LEASE_MS = 10_000;
export const START = Date.parse("2026-06-01T00:00:00.000Z");

export const allowAll: Authorize = () => ({ allow: true, reason: "synthetic_policy" });

export const isCode = (code: string) => (error: unknown) =>
  error instanceof OrchestratorError && error.code === code;

export const PRINCIPALS: readonly Principal[] = [
  { id: "writer-1", role: "writer", profiles: ["coder"] },
  { id: "writer-2", role: "writer", profiles: ["coder"] },
  { id: "writer-3", role: "writer", profiles: ["coder"] },
  { id: "reader-1", role: "reader", profiles: ["analyst"] },
  { id: "verifier-1", role: "verifier", profiles: ["checker"] },
  { id: "verifier-2", role: "verifier", profiles: ["checker"] },
  { id: "owner-1", role: "owner", profiles: [] },
];

/** A real temporary repository, a private state directory and a clock that only tests move. */
export class Bench {
  readonly root = mkdtempSync(join(tmpdir(), "ga-orch-"));
  readonly repo = join(this.root, "repo");
  now = START;
  #n = 0;

  constructor() {
    this.git("init", "-q", "-b", "main", this.repo);
    this.land({ "src/a.txt": "a\n", "src/b.txt": "b\n", "docs/c.txt": "c\n" });
  }

  git(...args: string[]): string {
    const where = args[0] === "init" ? [] : ["-C", this.repo];
    const identity = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
    // The machine's own Git settings, such as commit signing, must not affect the tests.
    const env = {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    return execFileSync("git", [...where, ...identity, ...args], { encoding: "utf8", env }).trim();
  }

  /** Commits files on main, as a person working outside the orchestrator would. */
  land(files: Readonly<Record<string, string>>): string {
    this.git("reset", "-q", "--hard");
    write(this.repo, files);
    this.git("add", "-A");
    this.git("commit", "-q", "-m", "outside");
    return this.head();
  }

  head(): string {
    return this.git("rev-parse", "refs/heads/main");
  }

  /** File content on main, not in any worktree. */
  show(path: string): string {
    return this.git("show", `refs/heads/main:${path}`);
  }

  open(
    overrides: { writable?: boolean; gitDir?: string; authorize?: Authorize } = {},
  ): Promise<Orchestrator> {
    return Orchestrator.open({
      dir: join(this.root, "state"),
      gitDir: join(this.repo, ".git"),
      branch: "main",
      project: "synthetic",
      repository: "synthetic/example",
      repositoryId: 1,
      authorize: allowAll,
      writable: true,
      principals: PRINCIPALS,
      profiles: { coder: "writer", analyst: "reader", checker: "verifier" },
      leaseMs: LEASE_MS,
      now: () => this.now,
      ...overrides,
    });
  }

  task(name: string, overrides: Partial<Draft<Task>> = {}): Task {
    const { digest: _, ...draft } = goldenTask;
    return sealRecord<"Task">({
      ...draft,
      id: `tsk_${name}`,
      profile: "coder",
      subject: { ...draft.subject, revision: this.head() },
      ...overrides,
    });
  }

  reader(name: string, overrides: Partial<Draft<Task>> = {}): Task {
    return this.task(name, {
      role: "reader",
      profile: "analyst",
      fileScopes: [],
      requiresReview: false,
      ...overrides,
    });
  }

  decision(digest: Sha256, overrides: Partial<Draft<Decision>> = {}): Decision {
    const { digest: _, ...draft } = goldenDecision;
    return sealRecord<"Decision">({
      ...draft,
      id: `dec_test-${this.#n++}`,
      createdAt: new Date(this.now).toISOString(),
      target: { digest, authoredBy: "writer-1" },
      ...overrides,
    });
  }

  promotion(digest: Sha256, overrides: Partial<Draft<Decision>> = {}): Decision {
    return this.decision(digest, {
      kind: "promotion",
      decidedBy: { id: "owner-1", role: "owner" },
      ...overrides,
    });
  }

  /** An owner accepts whatever is on the branch now. */
  adoption(overrides: Partial<Draft<Decision>> = {}): Decision {
    return this.decision(branchDigest("synthetic", "main", this.head()), {
      kind: "policy",
      decidedBy: { id: "owner-1", role: "owner" },
      ...overrides,
    });
  }

  /** Runs `work` while every Git call goes through a script, where `git` is the real one. */
  async withGit<T>(script: string, work: () => Promise<T>): Promise<T> {
    const before = process.env["PATH"];
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = join(this.root, "bin");
    write(bin, { git: `#!/bin/bash\ngit() { ${real} "$@"; }\n${script}\n` });
    chmodSync(join(bin, "git"), 0o755);
    process.env["PATH"] = `${bin}:${before}`;
    try {
      return await work();
    } finally {
      process.env["PATH"] = before;
    }
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

export function write(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** Leases a task, writes files and submits a passing result. Returns the patch digest. */
export async function propose(
  o: Orchestrator,
  taskId: string,
  files: Readonly<Record<string, string>>,
  principal = "writer-1",
): Promise<Sha256> {
  const lease: Lease = await o.acquire(taskId, principal);
  write(lease.worktree, files);
  const { submission } = await o.submit(lease, PASS);
  if (submission === null) throw new Error("nothing was submitted");
  return submission.digest;
}

export const stateOf = (o: Orchestrator, id: string) =>
  o.status().find((task) => task.id === id)?.state;
