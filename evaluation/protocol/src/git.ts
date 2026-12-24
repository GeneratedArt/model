import { spawnSync } from "node:child_process";
import { isSafeRelativePath } from "@generatedart/contracts";
import type { ReadAt } from "./score-answer.ts";

/** Reads committed bytes from a local clone. Never the working tree, and never the network. */
export function gitReader(repository: string): ReadAt {
  return (path, revision) => {
    if (!isSafeRelativePath(path) || !/^[0-9a-f]{40}$/.test(revision)) return undefined;
    const out = spawnSync(
      "git",
      ["-C", repository, "cat-file", "blob", `${revision}:${path}`],
      // A partial clone would otherwise fetch a missing object.
      { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } },
    );
    return out.status === 0 ? out.stdout : undefined;
  };
}
