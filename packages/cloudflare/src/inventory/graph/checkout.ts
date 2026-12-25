import { execFileSync } from "node:child_process";
import type { SourceFile, SourceSnapshot } from "./source.ts";

const WANTED =
  /^(wrangler\.(toml|jsonc?)|workers\/[^/]+\/wrangler\.(toml|jsonc?)|app\/astro\.config\.[a-z]+|scripts\/sync-d1-to-jekyll\.mjs)$/;

/** Reads the infrastructure files of one commit. The working tree and its settings are not used. */
export function snapshotFromGit(
  checkout: string,
  repository: string,
  revision: string,
  wranglerEnvironment: string | null,
): SourceSnapshot {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new TypeError("a full commit SHA is needed");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", checkout, "--no-replace-objects", ...args], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const files: SourceFile[] = git("ls-tree", "-r", "-z", "--name-only", revision)
    .split("\0")
    .filter((path) => WANTED.test(path))
    .map((path) => ({ path, text: git("cat-file", "blob", `${revision}:${path}`) }));
  return { repository, revision, files, wranglerEnvironment, evidenceClass: "observed" };
}
