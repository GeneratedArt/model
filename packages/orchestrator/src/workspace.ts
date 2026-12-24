import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Sha256, structuredDigest, sha256 } from "@generatedart/contracts";
import { OrchestratorError } from "./errors.ts";
import { isGitMetadata } from "./scope.ts";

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

/** Overrides every .gitattributes, so files are checked out and read back byte for byte. */
const RAW = "* -text -ident -filter -working-tree-encoding\n";

/** Creates a Git directory whose only settings are the ones written here. */
function layOut(gitDir: string, head: string): void {
  for (const dir of ["objects/info", "refs", "info"]) {
    mkdirSync(join(gitDir, dir), { recursive: true, mode: 0o700 });
  }
  writeFileSync(join(gitDir, "HEAD"), `${head}\n`);
  writeFileSync(join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(gitDir, "info/attributes"), RAW);
}

/**
 * Working copies of one local clone. Each is its own small repository that borrows the
 * clone's objects, so a worker shares no configuration, refs or hooks with anyone.
 *
 * All content is read and written through a private Git directory, which has no remote, filter,
 * monitor or replacement ref. The clone itself is only asked for one branch and to move it.
 * Git runs without hooks, prompts, credentials or the user's settings.
 */
export class Workspace {
  readonly #clone: string;
  readonly #own: string;
  readonly #root: string;

  /** `gitDir` is the clone's main Git directory, not that of a linked worktree. */
  constructor(gitDir: string, dir: string) {
    this.#clone = realpathSync(gitDir);
    if (!existsSync(join(this.#clone, "objects"))) {
      throw new OrchestratorError("git_failed", "not a main Git directory");
    }
    mkdirSync(join(dir, "worktrees"), { recursive: true, mode: 0o700 });
    this.#root = realpathSync(join(dir, "worktrees"));
    this.#own = join(realpathSync(dir), "coordinator.git");
    // Holds no state, so every start gets a fresh one.
    rmSync(this.#own, { recursive: true, force: true });
    layOut(this.#own, "ref: refs/heads/none");
    for (const name of readdirSync(this.#root)) {
      if (name.endsWith(".new")) rmSync(join(this.#root, name), { recursive: true, force: true });
    }
  }

  #git(args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [
          ...["core.hooksPath=/dev/null", "core.protectHFS=true"].flatMap((setting) => [
            "-c",
            setting,
          ]),
          ...args,
        ],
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
            GIT_ALLOW_PROTOCOL: "none",
            GIT_NO_LAZY_FETCH: "1",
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
          else {
            const command = args.find((arg) => !arg.startsWith("-")) ?? "git";
            reject(new OrchestratorError("git_failed", command, { cause: { exit: error.code } }));
          }
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    });
  }

  /** Runs in the private Git directory, on the clone's objects. */
  #repo(args: readonly string[], options: RunOptions = {}): Promise<Buffer> {
    const shallow = join(this.#clone, "shallow");
    return this.#git([`--git-dir=${this.#own}`, ...args], {
      ...options,
      env: {
        GIT_OBJECT_DIRECTORY: join(this.#clone, "objects"),
        ...(existsSync(shallow) ? { GIT_SHALLOW_FILE: shallow } : {}),
        ...options.env,
      },
    });
  }

  async #line(output: Promise<Buffer>): Promise<string> {
    return (await output).toString("utf8").trim();
  }

  /** The commit a branch of the clone points to. */
  resolve(branch: string): Promise<string> {
    const ref = `refs/heads/${branch}`;
    return this.#line(this.#git([`--git-dir=${this.#clone}`, "rev-parse", "--verify", ref]));
  }

  path(name: string): string {
    if (!/^[a-z0-9_-]+$/.test(name)) throw new OrchestratorError("invalid_task", "worktree name");
    return join(this.#root, name);
  }

  list(): string[] {
    return readdirSync(this.#root).filter((name) => /^[a-z0-9_-]+$/.test(name));
  }

  /** Built aside and then renamed, so a listed worktree is always complete. */
  async create(name: string, revision: string): Promise<string> {
    const path = this.path(name);
    const draft = `${path}.new`;
    const gitDir = join(draft, ".git");
    rmSync(draft, { recursive: true, force: true });
    try {
      layOut(gitDir, revision);
      const objects = join(this.#clone, "objects");
      writeFileSync(join(gitDir, "objects/info/alternates"), `${objects}\n`);
      const shallow = join(this.#clone, "shallow");
      if (existsSync(shallow)) copyFileSync(shallow, join(gitDir, "shallow"));
      const options = { cwd: draft, env: { GIT_INDEX_FILE: join(gitDir, "index") } };
      await this.#repo([`--work-tree=${draft}`, "read-tree", revision], options);
      await this.#repo([`--work-tree=${draft}`, "checkout-index", "--all", "-u"], options);
      if (existsSync(path)) throw new OrchestratorError("git_failed", "the worktree exists");
      renameSync(draft, path);
      return path;
    } catch (error) {
      rmSync(draft, { recursive: true, force: true });
      throw error;
    }
  }

  /** Idempotent. */
  remove(name: string): void {
    rmSync(this.path(name), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }

  /** Refuses what Git would skip without a word: nested repositories, sockets and the like. */
  #refuseSkipped(root: string, below = ""): void {
    for (const entry of readdirSync(join(root, below), { withFileTypes: true })) {
      const path = below === "" ? entry.name : `${below}/${entry.name}`;
      if (path === ".git") continue;
      if (isGitMetadata(entry.name)) {
        throw new OrchestratorError("unsafe_change", `${path} is Git metadata`);
      }
      if (entry.isDirectory()) this.#refuseSkipped(root, path);
      else if (!entry.isFile() && !entry.isSymbolicLink()) {
        throw new OrchestratorError("unsafe_change", `${path} is not a regular file`);
      }
    }
  }

  /**
   * Everything that differs from the base, including untracked files. It uses its own index
   * and ignores the worktree's Git state, which the worker could have changed. Files hidden
   * by .gitignore are included, and anything Git cannot record is refused.
   */
  async collect(name: string, baseRevision: string): Promise<Change> {
    if (!lstatSync(this.path(name), { throwIfNoEntry: false })?.isDirectory()) {
      throw new OrchestratorError("unsafe_change", "the worktree was replaced");
    }
    try {
      this.#refuseSkipped(this.path(name));
    } catch (error) {
      if (error instanceof OrchestratorError) throw error;
      throw new OrchestratorError("unsafe_change", "a directory cannot be read");
    }
    const scratch = mkdtempSync(join(tmpdir(), "ga-index-"));
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const git = (...args: string[]) =>
      this.#repo([`--work-tree=${this.path(name)}`, ...args], { env, cwd: this.path(name) });
    try {
      await git("read-tree", baseRevision);
      for (const entry of (await git("ls-files", "--stage", "-z")).toString("utf8").split("\0")) {
        const path = entry.slice(entry.indexOf("\t") + 1);
        const full = join(this.path(name), path);
        const isDirectory = lstatSync(full, { throwIfNoEntry: false })?.isDirectory() === true;
        if (entry.startsWith("160000 ") && isDirectory && readdirSync(full).length > 0) {
          throw new OrchestratorError("unsafe_change", `${path} is a submodule with files in it`);
        }
      }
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

  /**
   * Applies a diff in a worktree and commits the result without moving any branch. Fails with
   * `stale_patch` only if Git says that the diff does not fit, not if Git itself failed.
   */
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
      try {
        // Writes nothing, so exit 1 means a mismatch and never, say, a full disk.
        await git(["apply", "--check", "--index", "--binary", "--whitespace=nowarn", "-"], diff);
      } catch (error) {
        const { cause } = error as { cause?: { exit?: unknown } };
        if (cause?.exit !== 1) throw error;
        throw new OrchestratorError("stale_patch", "patch no longer applies");
      }
      await git(["apply", "--index", "--binary", "--whitespace=nowarn", "-"], diff);
      const tree = await this.#line(git(["write-tree"]));
      return await this.#line(git(["commit-tree", tree, "-p", parent, "-m", message]));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** Moves a branch only if it still points where the caller last saw it. */
  async advance(branch: string, to: string, from: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    await this.#git([`--git-dir=${this.#clone}`, "update-ref", ref, to, from]);
  }

  /** Whether `commit` is `head` or one of its ancestors. An unknown commit is not. */
  async contains(head: string, commit: string): Promise<boolean> {
    const input = Buffer.from(`${commit}\n`);
    const found = await this.#line(this.#repo(["cat-file", "--batch-check"], { input }));
    if (!/ commit \d+$/.test(found)) return false;
    return (await this.#line(this.#repo(["rev-list", "-n1", commit, `^${head}`]))) === "";
  }
}
