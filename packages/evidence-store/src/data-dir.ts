import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
  if (!existsSync(path) && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    // Creating a file here would create it wherever the link points.
    throw new Error("private data path is a broken link");
  }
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

/**
 * Throws if the path is in a Git work tree, where private data could be committed. Its directory
 * counts too: a file renamed over a link lands beside the link, not where the link points.
 */
export function requireOutsideWorkTree(path: string): void {
  if (isInsideWorkTree(path) || isInsideWorkTree(dirname(resolve(path)))) {
    throw new Error("private data must be outside every Git work tree");
  }
}

/** Opens a private file, creating it or tightening it so that only its owner has access. */
export function openPrivateFile(path: string, flags: "a" | "wx"): number {
  const fd = openSync(path, flags, 0o600);
  fchmodSync(fd, 0o600);
  return fd;
}

/** Makes a created, renamed or removed name durable. Some systems cannot open a directory. */
export function syncDirectory(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch {
    // Not supported here.
  } finally {
    closeSync(fd);
  }
}

/** Creates a private directory and any missing parents, so that they outlast a power failure. */
export function makePrivateDirectory(path: string): void {
  const first = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    syncDirectory(dirname(dir));
    if (dir === resolve(first) || dirname(dir) === dir) return;
  }
}

/** Always false on Windows, whose reported permissions do not reflect who has access. */
function isOpenToOthers(path: string): boolean {
  return process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0;
}

/**
 * Creates the directory with owner-only access. Refuses any path inside a Git work tree, and
 * an existing directory that others can use. It does not change that directory's permissions,
 * because it may be shared on purpose.
 */
export function openDataDir(path: string = dataDirPath()): string {
  requireOutsideWorkTree(path);
  makePrivateDirectory(path);
  if (isOpenToOthers(path)) {
    throw new Error("private data directory is open to other users; run chmod 700 on it");
  }
  return realpathSync(path);
}

/**
 * Opens a SQLite file for tables a package owns. The file must be outside every Git work
 * tree, unless it is `:memory:`. Databases are derived data: keep the source records too.
 */
export function openPrivateDatabase(
  path: string,
  options: { readOnly?: boolean } = {},
): DatabaseSync {
  const readOnly = options.readOnly ?? false;
  if (path !== ":memory:") {
    // Resolves a symlink at the file itself, then checks where it really points.
    openDataDir(dirname(path));
    requireOutsideWorkTree(path);
    // Created first so the file never exists with wider permissions.
    if (!readOnly) closeSync(openPrivateFile(path, "a"));
    else if (isOpenToOthers(path)) {
      throw new Error("private database is open to other users; run chmod 600 on it");
    }
  }
  const db = new DatabaseSync(path, { readOnly, enableForeignKeyConstraints: true });
  db.exec("PRAGMA trusted_schema = OFF");
  return db;
}
