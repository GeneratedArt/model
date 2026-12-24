import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** Location of private local data. See docs/adr/0002-private-storage.md. */
export function dataDirPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = env["GENERATEDART_HOME"];
  if (explicit !== undefined && explicit !== "") {
    if (!isAbsolute(explicit)) throw new Error("GENERATEDART_HOME must be an absolute path");
    return resolve(explicit);
  }
  const xdg = env["XDG_DATA_HOME"];
  const base = xdg !== undefined && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share");
  return join(base, "generatedart");
}

/** Follows symlinks on the part of the path that already exists. */
function realish(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path
    ? path
    : join(realish(parent), path.slice(parent.length).replace(/^\//, ""));
}

export function isInsideWorkTree(path: string): boolean {
  for (let dir = realish(resolve(path)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Creates the directory with owner-only access. Refuses any path inside a Git work tree. */
export function openDataDir(path: string = dataDirPath()): string {
  if (isInsideWorkTree(path)) {
    throw new Error("private data directory must be outside every Git work tree");
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return realpathSync(path);
}
