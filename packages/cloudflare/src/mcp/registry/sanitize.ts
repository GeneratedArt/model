/**
 * The last look at an answer before a model sees it. Adapters must already leave these things
 * out, so a hit here is a fault in one of them. It is a net with known mesh, not a proof.
 */
const SECRETS = [
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|cf(?:ut|at|k)_)[A-Za-z0-9_-]{16,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\b(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?[^\s"',;]{8,}/i,
  /\/\/[^\s/:@]+:[^\s/@]+@/,
];
/** Account, zone and database identifiers. A digest is longer and has a prefix. */
const IDS = /\b(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi;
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
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [clean(k), visit(v)]));
    return node;
  };
  const copy = visit(value);
  return found.length > 0 ? null : { value: copy, hidden };
}
