import { isSafeRelativePath } from "@generatedart/contracts";

// Compared without case, because some file systems treat a/B and a/b as one file.
const fold = (path: string) => path.normalize("NFC").toLowerCase();

/** A scope is an exact file, or a directory ending in a slash that covers everything below. */
export function covers(scope: string, path: string): boolean {
  return scope.endsWith("/") ? fold(path).startsWith(fold(scope)) : fold(scope) === fold(path);
}

export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => covers(x, y) || covers(y, x)));
}

/** A path Git reported, checked before it is trusted. Git metadata is never in scope. */
export function isAllowedPath(path: string): boolean {
  return isSafeRelativePath(path) && !fold(path).split("/").includes(".git");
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
