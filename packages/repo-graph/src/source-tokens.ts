/** Mask comments and strings without changing UTF-16 offsets or line numbering. */
export function maskSource(source: string, dialect: "rust" | "glsl" | "wgsl"): string {
  const chars = source.split("");
  let i = 0;
  const blank = (start: number, end: number) => {
    for (let offset = start; offset < end; offset++)
      if (chars[offset] !== "\n") chars[offset] = " ";
  };
  while (i < source.length) {
    const start = i;
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
    } else if (source.startsWith("/*", i)) {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        if (source.startsWith("*/", i)) {
          i += 2;
          depth--;
        } else if (dialect !== "glsl" && source.startsWith("/*", i)) {
          i += 2;
          depth++;
        } else i++;
      }
      if (depth !== 0) throw new Error("unclosed comment");
    } else if (
      dialect === "rust" &&
      source[i] === "r" &&
      (source[i + 1] === '"' || source[i + 1] === "#")
    ) {
      const raw = /^r(#{0,16})"/u.exec(source.slice(i, i + 19));
      if (raw === null) {
        i++;
        continue;
      }
      const close = '"' + (raw[1] ?? "");
      const end = source.indexOf(close, i + raw[0].length);
      if (end === -1) throw new Error("unclosed raw literal");
      i = end + close.length;
    } else if (source[i] === '"') {
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      if (i >= source.length) throw new Error("unclosed string");
      i++;
    } else if (
      dialect === "rust" &&
      source[i] === "'" &&
      /^'(?:[^'\\\n]|\\[^\n])'/u.test(source.slice(i, i + 5))
    ) {
      i += source[i + 1] === "\\" ? 4 : 3;
    } else {
      i++;
      continue;
    }
    blank(start, i);
  }
  return chars.join("");
}

/** Map every opening brace to its close, without rescanning nested definitions. */
export function braceSpans(code: string): ReadonlyMap<number, number> {
  const opens: number[] = [];
  const spans = new Map<number, number>();
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") opens.push(i);
    if (code[i] !== "}") continue;
    const start = opens.pop();
    if (start === undefined) throw new Error("unexpected closing brace");
    spans.set(start, i);
  }
  if (opens.length > 0) throw new Error("unclosed definition");
  return spans;
}
