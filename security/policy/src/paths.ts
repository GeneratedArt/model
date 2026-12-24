/**
 * Repository-relative path admission. Returns null for anything whose meaning
 * could differ between two readers (separators, case, unicode forms, dots).
 */
export function safeRelativePath(raw: string): string | null {
  if (raw.length === 0 || raw.length > 400) return null;
  if (!raw.isWellFormed() || raw !== raw.normalize("NFC")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(raw)) return null;
  if (/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(raw)) return null;
  if (raw.startsWith("/") || raw.endsWith("/")) return null;
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return null;
    if (segment !== segment.trim() || segment.endsWith(".")) return null;
    if (segment.toLowerCase() === ".git") return null;
  }
  return raw;
}

/** Like `isWithin`, where `*` stands for exactly one segment. Always case-sensitive. */
export function matchesPattern(path: string, pattern: string): boolean {
  const at = path.split("/");
  const want = pattern.split("/");
  // A file must lie below the pattern, so the directory name itself does not match.
  return at.length > want.length && want.every((w, i) => w === "*" || w === at[i]);
}

/** Prefix match on whole segments, case-insensitively for protected paths. */
export function isWithin(path: string, prefix: string, ignoreCase = false): boolean {
  const p = ignoreCase ? path.toLowerCase() : path;
  const base = (ignoreCase ? prefix.toLowerCase() : prefix).replace(/\/$/, "");
  return p === base || p.startsWith(`${base}/`);
}
