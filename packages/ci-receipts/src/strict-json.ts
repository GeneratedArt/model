import { Reject } from "./reject.ts";

export function decodeUtf8(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Reject("BAD_UTF8");
  }
  if (text.startsWith("\ufeff")) throw new Reject("BAD_UTF8", "byte order mark");
  return text;
}

/**
 * JSON.parse plus the checks it lacks: duplicate keys, nesting depth and
 * numbers that would silently lose precision.
 */
export function parseStrictJson(text: string, maxDepth = 32): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Reject("BAD_JSON");
  }
  // The text is now known to be valid JSON, so a small scanner is enough.
  const stack: (Set<string> | null)[] = [];
  const token = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]]|-?\d[\d.eE+-]*/g;
  const colon = /[ \t\r\n]*:/y;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const t = m[0];
    if (t === "{" || t === "[") {
      stack.push(t === "{" ? new Set() : null);
      if (stack.length > maxDepth) throw new Reject("BAD_JSON", "too deep");
    } else if (t === "}" || t === "]") {
      stack.pop();
    } else if (t[0] === '"') {
      colon.lastIndex = token.lastIndex;
      if (!colon.test(text)) continue;
      const keys = stack.at(-1);
      const key = JSON.parse(t) as string;
      if (keys?.has(key)) throw new Reject("DUPLICATE_KEY");
      if (key === "__proto__") throw new Reject("SCHEMA", "reserved key");
      keys?.add(key);
    } else if (
      !Number.isFinite(Number(t)) ||
      (/^-?\d+$/.test(t) && !Number.isSafeInteger(Number(t)))
    ) {
      throw new Reject("BAD_JSON", "number loses precision");
    }
  }
  return value;
}
