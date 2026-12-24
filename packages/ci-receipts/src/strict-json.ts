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
  try {
    scan(text, maxDepth);
  } catch (err) {
    // The scanner can run out of stack on a very long string of escapes.
    throw err instanceof Reject ? err : new Reject("BAD_JSON", "cannot be checked");
  }
  return value;
}

/** Runs on text that is already known to be valid JSON. */
function scan(text: string, maxDepth: number): void {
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
      (/^-?\d+$/.test(t) && !Number.isSafeInteger(Number(t))) ||
      decimal(t) !== decimal(String(Number(t)))
    ) {
      throw new Reject("BAD_JSON", "number loses precision");
    }
  }
}

/** Significant digits and exponent, so that 1.50, 1.5 and 15e-1 compare equal. */
function decimal(text: string): string {
  const [, whole = "", part = "", exponent = "0"] =
    /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text) ?? [];
  const digits = `${whole}${part}`.replace(/^0+/, "");
  const short = digits.replace(/0+$/, "");
  if (short === "") return "0";
  return `${short}e${Number(exponent) - part.length + digits.length - short.length}`;
}
