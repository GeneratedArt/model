import { execFileSync } from "node:child_process";

export interface TreeFile {
  path: string;
  blobSha: string;
  bytes: Uint8Array;
}

/** An immutable set of files. Everything downstream reads from this, never from a work tree. */
export interface Revision {
  repository: string;
  revision: string;
  committedAt: string;
  files: ReadonlyMap<string, TreeFile>;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

function git(dir: string, args: string[], input?: string): Buffer {
  return execFileSync("git", ["--no-replace-objects", "-C", dir, ...args], {
    maxBuffer: 256 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
}

/** Loads the text files selected by `include` from Git objects at a full commit SHA. */
export function loadGitRevision(
  dir: string,
  repository: string,
  revision: string,
  include: (path: string) => boolean,
): Revision {
  if (!FULL_SHA.test(revision)) throw new Error("revision must be a full commit SHA");
  if (git(dir, ["cat-file", "-t", revision]).toString().trim() !== "commit") {
    throw new Error("revision is not a commit");
  }
  const files = new Map<string, TreeFile>();
  for (const entry of git(dir, ["ls-tree", "-r", "-z", revision]).toString().split("\0")) {
    const match = /^\d{6} blob ([0-9a-f]{40})\t(.+)$/s.exec(entry);
    const [, blobSha, path] = match ?? [];
    if (blobSha === undefined || path === undefined || !include(path)) continue;
    files.set(path, { path, blobSha, bytes: git(dir, ["cat-file", "blob", blobSha]) });
  }
  // Read from the object itself, because `git show` obeys the checkout's configuration.
  const [header = ""] = git(dir, ["cat-file", "commit", revision]).toString().split("\n\n", 1);
  const seconds = Number(/^committer .* (\d+) [+-]\d{4}$/m.exec(header)?.[1]);
  return {
    repository,
    revision,
    committedAt: new Date(seconds * 1000).toISOString(),
    files,
  };
}

export function text(revision: Revision, path: string): string | undefined {
  const file = revision.files.get(path);
  return file === undefined
    ? undefined
    : new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
}

/** Files the product map reads. Artwork, images and pasted assets are never loaded. */
export function isMapped(path: string): boolean {
  if (
    !/(^|\/)(Gemfile|Gemfile\.lock|CNAME|\.replit|[^/]+\.(ts|mjs|js|astro|sol|toml|json|jsonc|yml|yaml|sql|md|txt|sh|html|template))$/.test(
      path,
    )
  ) {
    return false;
  }
  return (
    /^(workers|contracts|app|templates|docs|scripts|\.github)\//.test(path) ||
    /^site\/(_config[\w.-]*\.yml|CNAME|Gemfile|_data\/.*\.json|_projects\/.*\.md)$/.test(path) ||
    /^[^/]+\.(md|json|jsonc|yaml|yml|toml)$/.test(path) ||
    ["Gemfile", "Gemfile.lock", "CNAME", ".replit"].includes(path)
  );
}
