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

/**
 * What a secret looks like in other encodings, in lower case. Base64 depends on where the secret
 * starts, as in an encoded header, so only the part that depends on nothing around it is used.
 */
function forms(secret: string): string[] {
  const bytes = Buffer.from(secret);
  const base64 = [0, 1, 2].flatMap((shift) => {
    const shifted = Buffer.concat([Buffer.alloc(shift), bytes]);
    const [from, to] = [Math.ceil((shift * 8) / 6), Math.floor((shifted.length * 8) / 6)];
    return (["base64", "base64url"] as const).map((as) => shifted.toString(as).slice(from, to));
  });
  return [secret, bytes.toString("hex"), ...base64].map((form) => form.toLowerCase());
}

/** All text of a value in one piece: a secret can be split over several items. */
function* textsIn(item: Json, withNames: boolean, left = { n: MAX_ITEMS }): Generator<string> {
  if (--left.n < 0) throw new LeakError("output is too large to check");
  if (typeof item === "string") yield item;
  if (item === null || typeof item !== "object") return;
  for (const [name, value] of Object.entries(item)) {
    if (withNames && !Array.isArray(item)) yield name;
    yield* textsIn(value, withNames, left);
  }
}

function holds(value: Json, secrets: readonly string[]): boolean {
  return [true, false].some((withNames) => {
    let text = [...textsIn(value, withNames)].join("").replace(/\s+/g, "").toLowerCase();
    // Escaped once, or once more on the way.
    for (let i = 0; i < 3; i += 1) {
      if (secrets.some((secret) => text.includes(secret))) return true;
      text = text.replace(/%([0-9a-f]{2})/g, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)).toLowerCase(),
      );
    }
    return false;
  });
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
  if (holds(value, secrets)) throw new LeakError("output holds a credential");
  const clean = (text: string): string => {
    let out = text;
    for (const id of ids) out = out.replaceAll(id, "[id]");
    for (const pattern of PATTERNS) out = out.replace(pattern, "[redacted]");
    return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}[cut]` : out;
  };
  const walk = (item: Json): Json => {
    if (typeof item === "string") return clean(item);
    if (item === null || typeof item !== "object") return item;
    if (Array.isArray(item)) return (item as readonly Json[]).map(walk);
    return Object.fromEntries(Object.entries(item).map(([k, v]) => [clean(k), walk(v)]));
  };
  return walk(value);
}
