import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Real path of the nearest existing ancestor, plus what does not exist yet. */
export function resolvedPrivatePath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(resolvedPrivatePath(parent), basename(absolute));
}

export function insideWorkTree(path: string): boolean {
  for (let dir = resolvedPrivatePath(path); ; dir = dirname(dir)) {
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
  const target = resolvedPrivatePath(base);
  if (insideWorkTree(target)) throw new Error("private data cannot live inside a Git work tree");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);
  return target;
}

export function writePrivate(directory: string, name: string, content: string): void {
  if (basename(name) !== name) throw new Error("name must not contain a path");
  const target = join(privateDir(directory), name);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, target);
}
