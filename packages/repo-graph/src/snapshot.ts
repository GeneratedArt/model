/**
 * Read-only access to one immutable Git revision. Blobs are read from the object database,
 * never from a working tree, and nothing in the target repository is executed.
 */
import { execFileSync, spawnSync } from "node:child_process";

export interface TreeEntry {
  readonly path: string;
  readonly blob: string;
  readonly size: number;
}

export interface Snapshot {
  readonly identity?: { readonly repositoryId: number; readonly repository: string };
  readonly revision: string;
  readonly coverage?: "complete" | "selected";
  readonly committedAt: string;
  readonly entries: readonly TreeEntry[];
  read(blobs: readonly string[]): Map<string, Buffer>;
}

const SHA = /^[0-9a-f]{40}$/;
// Ignore user and system config so a hostile setting cannot make a read run a program.
const GIT_ENV = {
  PATH: process.env["PATH"] ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  LC_ALL: "C",
};

function git(repo: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, "-c", "core.fsmonitor=false", ...args], {
    env: GIT_ENV,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Resolves a ref to a full commit SHA. An index is always keyed by the SHA, never by the ref. */
export function resolveRevision(repo: string, ref: string): string {
  if (ref.startsWith("-")) throw new Error(`invalid ref: ${ref}`);
  const sha = git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  if (!SHA.test(sha)) throw new Error(`ref did not resolve to a commit: ${ref}`);
  return sha;
}

export function openSnapshot(repo: string, revision: string): Snapshot {
  if (!SHA.test(revision)) throw new Error("a snapshot needs a full 40-character commit SHA");
  // `git show` can run a signature program named in the repository's own config. This cannot.
  const commit = git(repo, ["cat-file", "commit", revision]);
  const seconds = /^committer .* (\d+) [+-]\d{4}$/m.exec(commit.split("\n\n")[0] ?? "")?.[1];
  if (seconds === undefined) throw new Error("commit has no committer date");
  const committedAt = new Date(Number(seconds) * 1000).toISOString();
  const entries: TreeEntry[] = [];
  for (const record of git(repo, ["ls-tree", "-r", "-l", "-z", "--full-tree", revision]).split(
    "\0",
  )) {
    const match = /^\d+ blob ([0-9a-f]{40})\s+(\d+)\t([\s\S]+)$/.exec(record);
    // Submodules and symlink targets outside the tree are not followed.
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) continue;
    if (record.startsWith("120000")) continue;
    entries.push({ blob: match[1], size: Number(match[2]), path: match[3] });
  }
  const allowed = new Set(entries.map(({ blob }) => blob));
  return {
    revision,
    coverage: "complete",
    committedAt,
    entries,
    read(blobs) {
      if (!blobs.every((blob) => allowed.has(blob)))
        throw new Error("blob is outside this revision");
      return readBlobs(repo, blobs);
    },
  };
}

function readBlobs(repo: string, blobs: readonly string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const wanted = [...new Set(blobs)];
  if (wanted.length === 0) return out;
  const result = spawnSync("git", ["-C", repo, "cat-file", "--batch"], {
    env: GIT_ENV,
    input: `${wanted.join("\n")}\n`,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`git cat-file failed: ${result.stderr.toString()}`);
  let offset = 0;
  for (const blob of wanted) {
    const newline = result.stdout.indexOf(10, offset);
    const header = result.stdout.subarray(offset, newline).toString("latin1");
    const match = /^([0-9a-f]{40}) blob (\d+)$/.exec(header);
    if (match?.[1] !== blob) throw new Error(`object ${blob} is missing from the mirror`);
    const size = Number(match[2]);
    out.set(blob, result.stdout.subarray(newline + 1, newline + 1 + size));
    offset = newline + 1 + size + 1;
  }
  return out;
}

export function changedPaths(repo: string, from: string, to: string): string[] {
  if (!SHA.test(from) || !SHA.test(to)) throw new Error("diff needs two full commit SHAs");
  return git(repo, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-only",
    "--no-renames",
    "-z",
    from,
    to,
  ])
    .split("\0")
    .filter(Boolean);
}

export function isAncestor(repo: string, older: string, newer: string): boolean {
  if (!SHA.test(older) || !SHA.test(newer)) throw new Error("ancestry needs two full commit SHAs");
  const result = spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", older, newer], {
    env: GIT_ENV,
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`cannot compare ${older} and ${newer}`);
}
