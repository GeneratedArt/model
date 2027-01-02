import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BASE_FILES, type FixtureFiles } from "./index.ts";

/** Git operations on a new local data-only fixture repository. */
export function fixtureGit(root: string) {
  const cwd = join(root, "fixture");
  mkdirSync(cwd, { mode: 0o700 });
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "none",
    GIT_NO_LAZY_FETCH: "1",
    GIT_AUTHOR_NAME: "GeneratedArt fixture",
    GIT_AUTHOR_EMAIL: "fixture@localhost",
    GIT_COMMITTER_NAME: "GeneratedArt fixture",
    GIT_COMMITTER_EMAIL: "fixture@localhost",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  git("init", "--quiet", "--initial-branch=fixture", "--object-format=sha1");
  for (const [path, content] of Object.entries(BASE_FILES)) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  }
  git("add", "--all", "--", ".");
  git("commit", "--quiet", "-m", "Pinned synthetic engineering baseline");
  const textual = (...args: string[]) =>
    git(...args)
      .toString("utf8")
      .trim();
  return {
    base: textual("rev-parse", "HEAD"),
    gitDir: join(cwd, ".git"),
    head: () => textual("rev-parse", "refs/heads/fixture"),
    tree: (revision: string) => textual("rev-parse", revision + "^{tree}"),
    reverse: (from: string, to: string) =>
      git("diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", from, to, "--"),
  };
}

export function readFixture(worktree: string): FixtureFiles {
  const paths = Object.keys(BASE_FILES) as (keyof FixtureFiles)[];
  return Object.fromEntries(
    paths.map((path) => [path, readFileSync(join(worktree, path), "utf8")]),
  ) as FixtureFiles;
}
