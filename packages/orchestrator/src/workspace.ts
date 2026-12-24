import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Sha256, structuredDigest, sha256 } from "@generatedart/contracts";
import { OrchestratorError } from "./errors.ts";

const MAX_DIFF_BYTES = 32 * 1024 * 1024;

export interface Change {
  readonly baseRevision: string;
  readonly files: readonly string[];
  readonly diff: Buffer;
  /** Binds the diff to its base, so the same edit on another base is another patch. */
  readonly digest: Sha256;
}

interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: Buffer;
}

/**
 * Local worktrees of one repository. Runs Git without hooks, prompts, credentials, or the
 * user's configuration, and never contacts a remote.
 */
export class Workspace {
  readonly #gitDir: string;
  readonly #root: string;

  constructor(gitDir: string, root: string) {
    this.#gitDir = realpathSync(gitDir);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.#root = realpathSync(root);
  }

  #git(args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        ["-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args],
        {
          cwd: options.cwd ?? this.#root,
          encoding: "buffer",
          maxBuffer: MAX_DIFF_BYTES,
          timeout: 60_000,
          // A minimal environment, so credentials and Git settings are not inherited.
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            HOME: this.#root,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "orchestrator",
            GIT_AUTHOR_EMAIL: "orchestrator@localhost",
            GIT_COMMITTER_NAME: "orchestrator",
            GIT_COMMITTER_EMAIL: "orchestrator@localhost",
            ...options.env,
          },
        },
        (error, stdout) => {
          // Git's own message can quote file content, so only the command is named.
          if (error === null) resolve(stdout);
          else reject(new OrchestratorError("git_failed", args[0] ?? "git"));
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    });
  }

  #repo(args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    return this.#git([`--git-dir=${this.#gitDir}`, ...args], options);
  }

  async #line(output: Promise<Buffer>): Promise<string> {
    return (await output).toString("utf8").trim();
  }

  resolve(ref: string): Promise<string> {
    return this.#line(this.#repo(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]));
  }

  path(name: string): string {
    if (!/^[a-z0-9_-]+$/.test(name)) throw new OrchestratorError("invalid_task", "worktree name");
    return join(this.#root, name);
  }

  list(): string[] {
    return readdirSync(this.#root).filter((name) => /^[a-z0-9_-]+$/.test(name));
  }

  async create(name: string, revision: string): Promise<string> {
    const path = this.path(name);
    await this.#repo(["worktree", "add", "--detach", "--quiet", path, revision]);
    return path;
  }

  /** Idempotent. */
  async remove(name: string): Promise<void> {
    rmSync(this.path(name), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    await this.#repo(["worktree", "prune"]);
  }

  /**
   * Everything that differs from the base, including untracked files. It uses its own index
   * and ignores the worktree's Git state, which the worker could have changed. Files hidden
   * by .gitignore are included, so nothing is dropped silently.
   */
  async collect(name: string, baseRevision: string): Promise<Change> {
    if (!lstatSync(this.path(name), { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorError("unsafe_change", "the worktree was replaced");
    }
    const scratch = mkdtempSync(join(tmpdir(), "ga-index-"));
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const git = (...args: string[]) =>
      this.#repo([`--work-tree=${this.path(name)}`, ...args], { env, cwd: this.path(name) });
    try {
      await git("read-tree", baseRevision);
      await git("add", "--all", "--force", "--", ".");
      const compare = ["diff-index", "--cached", "--no-renames", "--no-ext-diff"];
      const raw = (await git(...compare, "--raw", "-z", "--full-index", baseRevision))
        .toString("utf8")
        .split("\0");
      const files: string[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const [oldMode, newMode] = (raw[i] ?? "").slice(1).split(" ");
        const file = raw[i + 1] ?? "";
        // Links and submodules can point outside the scope they are checked against.
        if ([oldMode, newMode].some((mode) => mode === "120000" || mode === "160000")) {
          throw new OrchestratorError("unsafe_change", `${file} is a link or submodule`);
        }
        files.push(file);
      }
      files.sort();
      const diff = await git(
        ...compare,
        "--patch",
        "--binary",
        "--full-index",
        "--no-textconv",
        "--no-color",
        baseRevision,
      );
      const digest = structuredDigest("patch/v1", { baseRevision, diff: sha256(diff) });
      return { baseRevision, files, diff, digest };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Paths that differ between two commits. */
  async changedBetween(from: string, to: string): Promise<string[]> {
    const output = await this.#repo([
      "diff-tree",
      "-r",
      "-z",
      "--name-only",
      "--no-renames",
      from,
      to,
    ]);
    return output.toString("utf8").split("\0").filter(Boolean);
  }

  /** Applies a diff in a worktree and commits the result without moving any branch. */
  async commitPatch(name: string, parent: string, diff: Buffer, message: string): Promise<string> {
    const scratch = mkdtempSync(join(tmpdir(), "ga-index-"));
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const git = (args: readonly string[], input?: Buffer) =>
      this.#repo([`--work-tree=${this.path(name)}`, ...args], {
        env,
        cwd: this.path(name),
        ...(input === undefined ? {} : { input }),
      });
    try {
      await git(["read-tree", parent]);
      await git(["update-index", "--refresh", "-q"]);
      await git(["apply", "--index", "--binary", "--whitespace=nowarn", "-"], diff);
      const tree = await this.#line(git(["write-tree"]));
      return await this.#line(git(["commit-tree", tree, "-p", parent, "-m", message]));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Moves a branch only if it still points where the caller last saw it. */
  async advance(branch: string, to: string, from: string): Promise<void> {
    await this.#repo(["update-ref", `refs/heads/${branch}`, to, from]);
  }

  /** Whether `commit` is `head` or one of its ancestors. */
  async contains(head: string, commit: string): Promise<boolean> {
    const missing = await this.#line(
      this.#repo(["rev-list", "--max-count=1", commit, `^${head}`]).catch(() => Buffer.from("x")),
    );
    return missing === "";
  }
}
