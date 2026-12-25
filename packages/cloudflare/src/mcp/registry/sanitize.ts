/**
 * The last look at an answer before a model sees it. Adapters must already leave these things
 * out, so a hit here is a fault in one of them. It is a net with known mesh, not a proof.
 */
const SECRETS = [
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|glpat-|cf(?:ut|at|k)_)[A-Za-z0-9_-]{16,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  // No \b in front: an underscore is a word character, so it would miss CF_API_TOKEN.
  /(?:(?:api|access|auth|private|secret)[_-]?key|secret|password)[\\"']*\s*[:=]\s*[\\"']*[^\s\\"',;]{8,}/i,
  // Words joined by hyphens are a name, such as the Worker in "Token: rotation-worker".
  /token[\\"']*\s*[:=]\s*[\\"']*(?![a-z]+(?:-[a-z]+)+(?:[\s\\"',;]|$))[^\s\\"',;]{8,}/i,
  /authorization[\\"']*\s*[:=]\s*[\\"']*(?:basic|bearer|token)\s+\S{8,}/i,
  // Any other scheme. Its value has a digit or a sign that a word does not have.
  /authorization[\\"']*\s*[:=]\s*[\\"']*[a-z][\w-]*\s+(?=\S*[0-9=+/])\S{8,}/i,
  /\b(?:pass|passwd|passphrase|pwd)[\\"']*\s*[:=]\s*[\\"']*(?=\S*[0-9A-Z])[^\s\\"',;]{8,}/,
  // An origin CA key of Cloudflare.
  /\bv1\.0-[0-9a-f]{16,}-[0-9a-f]{32,}/i,
  // An API token of Cloudflare without its newer prefix: 40 characters of all three sorts.
  /(?<![\w-])(?=[\w-]{40}(?![\w-]))(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*[0-9])[\w-]{40}/,
  /cf_(?:authorization|appsession)[\\"']*\s*[:=]\s*[\\"']*[^\s\\"',;]{8,}/i,
  /\bcookie[\\"']*\s*[:=]\s*[\\"']*[^\s=;]+=[^\s;]{8,}/i,
  // Signed URLs.
  /(?:x-amz-(?:signature|credential|security-token)|[?&](?:sig|signature))=[^\s&"']{8,}/i,
  /\/\/[^\s/:@]+:[^\s/@]+@/,
];
/**
 * Account, zone and database identifiers. A digest is longer. The character before may be part
 * of an escape such as %2F, which only looks like a digit.
 */
const IDS =
  /(?:(?<![0-9a-f])|(?<=%[0-9a-f]{2}))(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/gi;
export const HIDDEN_ID = "[provider-id]";

export const looksSecret = (text: string): boolean => SECRETS.some((r) => r.test(text));

/** A plain copy without provider identifiers, or `null` if a secret was found anywhere. */
export function sanitize(value: unknown): { value: unknown; hidden: number } | null {
  let hidden = 0;
  const found: string[] = [];
  const clean = (text: string): string => {
    if (looksSecret(text)) found.push("secret");
    return text.replace(IDS, () => {
      hidden++;
      return HIDDEN_ID;
    });
  };
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") return clean(node);
    if (Array.isArray(node)) return node.map(visit);
    if (typeof node === "object" && node !== null)
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => {
          // Neither half may look like a secret alone.
          if (typeof v === "string" && looksSecret(`${k}=${v}`)) found.push("secret");
          return [clean(k), visit(v)];
        }),
      );
    return node;
  };
  const copy = visit(value);
  return found.length > 0 ? null : { value: copy, hidden };
}

/**
 * A copy of a sanitized value without the entries of lists in which something was hidden, or
 * null if something was hidden outside of a list. The innermost list loses the entry.
 */
export function withoutHidden(value: unknown): unknown {
  const holds = (node: unknown): boolean => {
    if (typeof node === "string") return node.includes(HIDDEN_ID);
    if (typeof node !== "object" || node === null) return false;
    return Object.entries(node).some(([key, inner]) => key.includes(HIDDEN_ID) || holds(inner));
  };
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit).filter((entry) => !holds(entry));
    if (typeof node !== "object" || node === null) return node;
    return Object.fromEntries(Object.entries(node).map(([key, inner]) => [key, visit(inner)]));
  };
  const left = visit(value);
  return holds(left) ? null : left;
}
