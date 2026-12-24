import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Real path of the nearest existing ancestor, plus what does not exist yet. */
function real(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(real(parent), basename(absolute));
}

export function insideWorkTree(path: string): boolean {
  for (let dir = real(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Creates an owner-only directory outside every Git work tree. See ADR 0002. */
export function privateDir(path?: string): string {
  const home = process.env["GENERATEDART_HOME"];
  if (path === undefined && home !== undefined && !isAbsolute(home)) {
    throw new Error("GENERATEDART_HOME must be an absolute path");
  }
  const base =
    path ??
    home ??
    join(process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share"), "generatedart");
  const target = real(base);
  if (insideWorkTree(target)) throw new Error("private data cannot live inside a Git work tree");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);
  return target;
}

/**
 * Checks where a private SQLite file goes and creates it owner-only. `openPrivateDatabase` in
 * `packages/evidence-store` (#2) replaces this once it is on main.
 */
export function privateDatabase(location: string): string {
  if (location === ":memory:") return location;
  const target = real(location);
  if (insideWorkTree(target)) throw new Error("private data cannot live inside a Git work tree");
  closeSync(openSync(target, "a", 0o600));
  chmodSync(target, 0o600);
  return target;
}

export function writePrivate(directory: string, name: string, content: string): void {
  if (basename(name) !== name) throw new Error("name must not contain a path");
  const target = join(privateDir(directory), name);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, target);
}
