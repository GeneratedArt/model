/** Plain JSON, as a provider sends it. */
export type Json =
  string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

const PATTERNS: readonly RegExp[] = [
  /\bBearer\s+\S+/gi,
  /\bcf[a-z]{1,3}_[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
  // Provider account, zone and token IDs, and UUIDs.
  /\b[0-9a-f]{32}\b/gi,
  /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
];
const MAX_TEXT = 2000;
const MAX_ITEMS = 10_000;

function forms(secret: string): string[] {
  const base64 = Buffer.from(secret).toString("base64").replace(/=+$/, "");
  const url = Buffer.from(secret).toString("base64url");
  const hex = Buffer.from(secret).toString("hex");
  return [...new Set([secret, encodeURIComponent(secret), base64, url, hex])];
}

/** Thrown when output holds a token. Hiding only that part would leave the rest looking safe. */
export class LeakError extends Error {
  override readonly name = "LeakError";
}

/**
 * Last check before anything leaves. A tool already picks the fields it returns; this catches what
 * should not have been in them. Any form of a known token stops the output, and known provider IDs
 * and text that looks like a credential, an ID or an address are replaced.
 */
export function redact(
  value: Json,
  known: { readonly secrets: readonly string[]; readonly ids: readonly string[] },
): Json {
  const secrets = known.secrets.filter((s) => s !== "").flatMap(forms);
  const ids = known.ids.filter((id) => id !== "").sort((a, b) => b.length - a.length);
  let left = MAX_ITEMS;
  const clean = (text: string): string => {
    const joined = text.replace(/\s+/g, "");
    if (secrets.some((s) => text.includes(s) || joined.includes(s))) {
      throw new LeakError("output holds a credential");
    }
    let out = text;
    for (const id of ids) out = out.replaceAll(id, "[id]");
    for (const pattern of PATTERNS) out = out.replace(pattern, "[redacted]");
    return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}[cut]` : out;
  };
  const walk = (item: Json): Json => {
    if (--left < 0) throw new LeakError("output is too large to check");
    if (typeof item === "string") return clean(item);
    if (item === null || typeof item !== "object") return item;
    if (Array.isArray(item)) return (item as readonly Json[]).map(walk);
    return Object.fromEntries(Object.entries(item).map(([k, v]) => [clean(k), walk(v)]));
  };
  return walk(value);
}
