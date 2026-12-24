import { spawnSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { ContractError, type Sha256, sha256, structuredDigest } from "@generatedart/contracts";

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  /** Git mode after the change. 000000 when deleted. */
  mode: string;
  added: { line: number; text: string }[];
  removed: { line: number; text: string }[];
}

interface GitOptions {
  cwd?: string;
  input?: Uint8Array;
  env?: Record<string, string | undefined>;
}

/**
 * Builds trees from a repository without changing it. New objects and the index live in a scratch
 * directory, and files are written from the index, so attributes cannot hide a file from review.
 */
export class Trees {
  readonly scratch: string;
  readonly #env: Record<string, string>;
  readonly #gitDir: string;
  #counter = 0;

  constructor(repository: string) {
    this.scratch = mkdtempSync(join(tmpdir(), "gart-review-"));
    this.#env = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: this.scratch,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    const objects = this.#git(["rev-parse", "--path-format=absolute", "--git-path", "objects"], {
      cwd: repository,
    }).trim();
    // A private Git directory that only borrows objects. The repository's own configuration, filters,
    // hooks and replace refs can be set by whoever wrote the patch, so none of them apply here.
    this.#gitDir = join(this.scratch, "git");
    this.#git(["init", "-q", "--bare", "--template=", this.#gitDir], { cwd: this.scratch });
    mkdirSync(join(this.#gitDir, "objects", "info"), { recursive: true });
    writeFileSync(join(this.#gitDir, "objects", "info", "alternates"), `${objects}\n`);
  }

  close(): void {
    rmSync(this.scratch, { recursive: true, force: true });
  }

  #run(args: string[], options: GitOptions = {}) {
    return spawnSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args],
      {
        cwd: options.cwd ?? this.#gitDir,
        env: { ...this.#env, ...options.env },
        input: options.input,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  }

  #git(args: string[], options: GitOptions = {}): string {
    const out = this.#run(args, options);
    if (out.status !== 0) {
      throw new ContractError("unresolved_reference", `git ${args[0] ?? ""} failed`);
    }
    return out.stdout.toString("utf8");
  }

  treeOf(revision: string): string {
    if (!/^[0-9a-f]{40}$/.test(revision)) {
      throw new ContractError("schema_violation", "a full commit SHA is required");
    }
    // A tree or tag also resolves to a tree, and neither is the commit that was named.
    const kind = this.#git(["cat-file", "-t", revision]).trim();
    if (kind !== "commit") throw new ContractError("schema_violation", "not a commit");
    return this.#git(["rev-parse", "--verify", `${revision}^{tree}`]).trim();
  }

  /** The tree after a patch, or null when it does not apply exactly. */
  apply(tree: string, patch: Uint8Array, reverse = false): string | null {
    const env = { GIT_INDEX_FILE: join(this.scratch, `index-${(this.#counter += 1)}`) };
    this.#git(["read-tree", tree], { env });
    const applied = this.#run(
      ["apply", "--cached", "--whitespace=nowarn", ...(reverse ? ["--reverse"] : []), "-"],
      { env, input: patch },
    );
    return applied.status === 0 ? this.#git(["write-tree"], { env }).trim() : null;
  }

  /** Writes a tree into a new directory. */
  extract(tree: string): string {
    const n = (this.#counter += 1);
    const directory = join(this.scratch, `tree-${n}`);
    mkdirSync(directory);
    const env = { GIT_INDEX_FILE: join(this.scratch, `index-${n}`) };
    this.#git(["read-tree", tree], { env });
    this.#git(["checkout-index", "--all", `--prefix=${directory}/`], {
      env: { ...env, GIT_WORK_TREE: directory, GIT_DIR: this.#gitDir },
    });
    return directory;
  }

  copy(directory: string): string {
    const target = join(this.scratch, `copy-${(this.#counter += 1)}`);
    cpSync(directory, target, { recursive: true, verbatimSymlinks: true });
    return target;
  }

  diff(from: string, to: string): ChangedFile[] {
    // Renames are reported as a delete and an add, so a moved test is still a removed test.
    const raw = this.#git(["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to]).split("\0");
    const files: ChangedFile[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [, mode = "", , , letter = ""] = (raw[i] ?? "").split(" ");
      const path = raw[i + 1] ?? "";
      const status = letter === "A" ? "added" : letter === "D" ? "deleted" : "modified";
      files.push({ path, status, mode, ...this.#lines(from, to, path) });
    }
    return files;
  }

  #lines(from: string, to: string, path: string): Pick<ChangedFile, "added" | "removed"> {
    const text = this.#git([
      "diff-tree",
      "-p",
      "-U0",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      from,
      to,
      "--",
      `:(literal)${path}`,
    ]);
    const added: ChangedFile["added"] = [];
    const removed: ChangedFile["removed"] = [];
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    for (const line of text.split("\n")) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        inHunk = true;
      } else if (inHunk && line.startsWith("+"))
        added.push({ line: newLine++, text: line.slice(1) });
      else if (inHunk && line.startsWith("-"))
        removed.push({ line: oldLine++, text: line.slice(1) });
    }
    return { added, removed };
  }
}

/** Git modes for a symbolic link and a submodule. Following either could leave the tree. */
export const LINK_MODES: readonly string[] = ["120000", "160000"];

/** False when any part of the path is a link, so writing there could change another file. */
export function isPlainPath(directory: string, path: string): boolean {
  let at = directory;
  for (const part of path.split("/")) {
    if (part === "" || part === "." || part === "..") return false;
    at = join(at, part);
    const found = lstatSync(at, { throwIfNoEntry: false });
    if (found === undefined) return true;
    if (found.isSymbolicLink()) return false;
  }
  return true;
}

export function listFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .sort();
}

/**
 * Names one patch on one base, exactly as the orchestrator does when work is submitted. The contract
 * allows no other digest, or an approval given there would not be found here.
 */
export const patchDigest = (baseRevision: string, patch: Uint8Array): Sha256 =>
  structuredDigest("patch/v1", { baseRevision, diff: sha256(patch) });

/** One digest for a directory: every path with the digest of its bytes. */
export function directoryDigest(directory: string): string {
  return structuredDigest(
    "review-directory/v1",
    listFiles(directory).map((path) => [path, sha256(readFileSync(join(directory, path)))]),
  );
}

/** Commits a directory to a new repository with fixed metadata, so its SHA is reproducible. */
export function importDirectory(source: string, target: string): string {
  cpSync(source, target, { recursive: true });
  const git = (...args: string[]) => {
    const date = "2026-01-01T00:00:00Z";
    const out = spawnSync("git", args, {
      cwd: target,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: target,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_DATE: date,
      },
    });
    if (out.status !== 0) throw new Error(`git ${args[0] ?? ""} failed`);
    return out.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("add", "--all");
  git("commit", "-q", "-m", "Synthetic fixture");
  return git("rev-parse", "HEAD");
}

export function replaceInFile(
  directory: string,
  path: string,
  find: string,
  replace: string,
): boolean {
  if (!isPlainPath(directory, path)) return false;
  const file = join(directory, path);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  if (text.split(find).length !== 2) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    text.replace(find, () => replace),
  );
  return true;
}
