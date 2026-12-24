/** Lossy decode is safe here because the result is only searched or parsed, never hashed. */
export function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

/** Whether any object repeats a key. `text` has to be valid JSON already. */
function repeatsKey(text: string): boolean {
  const open: Set<unknown>[] = [];
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === "{") open.push(new Set());
    else if (token === "}") open.pop();
    else if (key !== undefined) {
      const name: unknown = JSON.parse(key);
      if (open.at(-1)?.has(name)) return true;
      open.at(-1)?.add(name);
    }
  }
  return false;
}

/** A JSON object, or null for anything else. Readers disagree about repeated keys, so also for them. */
export function parseStrictJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) && !repeatsKey(text)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
