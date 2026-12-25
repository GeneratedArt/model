import { sha256 } from "@generatedart/contracts";
import type { Section } from "./provider.ts";

export interface Piece {
  readonly tab: string | null;
  readonly range: string | null;
  /** Half-open byte offsets into the section's text. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly digest: string;
}

const MAX_CHARS = 1200;

export function columnName(index: number): string {
  let out = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  }
  return out;
}

export const sectionText = (s: Section): string =>
  s.kind === "text"
    ? s.text
    : s.rows.map((r) => r.map((c) => c.replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");

/**
 * Splits on blank lines, and one passage per sheet row. A small edit therefore changes few
 * passages. Offsets and ranges point back at the exact export.
 */
export function split(section: Section): Piece[] {
  const text = sectionText(section);
  const spans: { start: number; end: number; range: string | null }[] = [];
  if (section.kind === "table") {
    let start = 0;
    text.split("\n").forEach((line, i) => {
      const width = section.rows[i]?.length ?? 0;
      if (line.trim() !== "") {
        const range = `A${i + 1}:${columnName(Math.max(width - 1, 0))}${i + 1}`;
        spans.push({ start, end: start + line.length, range });
      }
      start += line.length + 1;
    });
  } else {
    for (const m of text.matchAll(/\S(?:[^\n]|\n(?!\s*\n))*/g)) {
      const body = m[0].trimEnd();
      for (let at = 0; at < body.length;) {
        let end = Math.min(body.length, at + MAX_CHARS);
        if (end < body.length) {
          const space = body.lastIndexOf(" ", end);
          if (space > at) end = space + 1;
          // Never cut a surrogate pair in half.
          else if (/[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end -= 1;
        }
        spans.push({ start: m.index + at, end: m.index + end, range: null });
        at = end;
      }
    }
  }
  let chars = 0;
  let bytes = 0;
  return spans.map(({ start, end, range }) => {
    bytes += Buffer.byteLength(text.slice(chars, start));
    chars = start;
    const body = text.slice(start, end);
    return {
      tab: section.tab,
      range,
      start: bytes,
      end: bytes + Buffer.byteLength(body),
      text: body,
      digest: sha256(body),
    };
  });
}
