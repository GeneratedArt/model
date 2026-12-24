import { isSafeRelativePath } from "@generatedart/contracts";

// Compared without case, because some file systems treat a/B and a/b as one file. Going through
// both cases also joins letters with several forms, such as the two lowercase sigmas.
const fold = (path: string) =>
  path.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC").replace(/\/$/, "");

/** Whether one is the other or a directory above it. A path cannot be both file and directory. */
function related(a: string, b: string): boolean {
  const [x, y] = [fold(a), fold(b)];
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** A scope is an exact file, or a directory ending in a slash that covers everything below. */
export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => related(x, y)));
}

export const isGitMetadata = (name: string) => fold(name) === ".GIT";

/** A path Git reported, checked before it is trusted. Git metadata is never in scope. */
export function isAllowedPath(path: string): boolean {
  return isSafeRelativePath(path) && !path.split("/").some(isGitMetadata);
}

/**
 * Whether a change is inside the scopes. Unlike overlap, this is case-sensitive: a scope of
 * `src/` does not permit creating `SRC/`.
 */
export function inScope(scopes: readonly string[], path: string): boolean {
  return (
    isAllowedPath(path) &&
    scopes.some((scope) => (scope.endsWith("/") ? path.startsWith(scope) : scope === path))
  );
}
