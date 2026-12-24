import { readPage } from "./html.ts";

/** What loads a file, which decides how it is read. */
export type Use = "script" | "module" | "style" | "page" | "asset";

/** A reference and the file it is resolved against. */
export interface Reference {
  from: string;
  to: string;
  use: Use;
  /** A module name without a path. Only an import map can say which file it means. */
  bare?: boolean;
  /** False when this may be text that only looks like code. */
  certain: boolean;
}

export interface Scan {
  references: Reference[];
  /** False when something was found that this scan cannot read. A missing file may then be hidden. */
  complete: boolean;
  /** Whether the page has an import map, which this scan does not apply. */
  importMap: boolean;
}

export const ENTRY = "index.html";

/** Elements that load what these attributes name. Links that a visitor follows are not among them. */
const LOADING = new Set(
  "script link img image feimage audio video source track iframe frame embed object use input".split(
    " ",
  ),
);
const REFERENCE_ATTRIBUTES = ["src", "href", "xlink:href", "poster", "data"];
/** These change or hold other references, and none of them is read. */
const UNREAD_ATTRIBUTES = ["srcset", "imagesrcset", "srcdoc"];
/** Text for people, in which a character reference changes nothing that is loaded. */
const TEXT_ATTRIBUTES = ["title", "alt", "content", "placeholder", "value", "aria-label"];
const CHARACTER_REFERENCE = /&(?:#|[a-z]+;)/i;

interface Code {
  /** The source with comments blanked out, as far as they are known to be comments. */
  text: string;
  /** Whether the code at a position is known to be code. */
  certain: (at: number) => boolean;
  /** Whether a position is known to be inside a string. */
  quoted: (at: number) => boolean;
}

/**
 * Finds the end of the string or template that starts at `start`. A pattern would need stack space
 * for every character, and an artwork can hold megabytes of image data in one string.
 */
function readString(text: string, start: number): { end: number; closed: boolean } {
  const quote = text[start];
  for (let at = start + 1; at < text.length; at += 1) {
    const character = text[at];
    if (character === quote) return { end: at + 1, closed: true };
    if (character === "\\") at += 1;
    else {
      const newLine = character === "\n" || character === "\r";
      const code = character === "$" && text[at + 1] === "{";
      if (quote === "`" ? code : newLine) return { end: at, closed: false };
    }
  }
  return { end: text.length, closed: false };
}

/**
 * Reads comments and strings exactly, up to the first place where that needs a full parser: a slash
 * that may divide or begin a regular expression, a template with code in it, or a string that does
 * not end. Nothing after that place is dropped, and nothing found there is certain.
 */
function readCode(source: string): Code {
  const token = /\/\/.*|\/\*[^]*?\*\/|["'`/]|<!--|-->/g;
  const inString = new Uint8Array(source.length);
  let text = "";
  let at = 0;
  // A first line that begins with `#!` is a comment, whatever it holds.
  let end = source.startsWith("#!") ? 0 : source.length;
  for (let match = token.exec(source); match !== null && end > 0; match = token.exec(source)) {
    const [found] = match;
    if (found.startsWith("//") || found.startsWith("/*")) {
      text += source.slice(at, match.index) + found.replace(/[^\n\r\u2028\u2029]/g, " ");
      at = token.lastIndex;
      continue;
    }
    const string = /["'`]/.test(found) ? readString(source, match.index) : null;
    if (string?.closed !== true) {
      end = match.index;
      break;
    }
    inString.fill(1, match.index, string.end);
    token.lastIndex = string.end;
  }
  return {
    text: text + source.slice(at),
    certain: (index) => index < end,
    quoted: (index) => inString[index] === 1,
  };
}

/** A piece of what may stand in an import list. A string or another keyword ends the list. */
const CLAUSE_PART =
  /\s+|\/\*[^]{0,2000}?\*\/|\/\/.*|[*{},]+|(?!(?:import|export|from)\b)[\p{ID_Continue}$]+/uy;
const MODULE_NAME = /"([^"\\\n]*)"|'([^'\\\n]*)'/y;

/** A name or path, and whether it is known to stand in code. */
interface Found {
  to: string;
  certain: boolean;
}

/**
 * Reads the `import` and `export` forms that name a file. Each stretch of code is passed once, so the
 * cost is linear. The same words in strings and comments are skipped where what follows them cannot
 * be such a form. A classic script can hold only `import(…)`.
 */
function moduleNames(
  { text: code, certain, quoted }: Code,
  classic: boolean,
): { names: Found[]; complete: boolean } {
  const names: Found[] = [];
  let complete = true;
  const KEYWORD = /(?<![\p{ID_Continue}$]|(?<!\.\.)\.)(?:import|export)(?![\p{ID_Continue}$])/gu;
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(code);
    at += match?.[0].length ?? 0;
    return match;
  };
  const skipClause = (): void => {
    while (take(CLAUSE_PART) !== null);
  };
  let start = 0;
  /** Goes on after what was read. A keyword passed on the way may have been code, not a comment. */
  const next = (): RegExpExecArray | null => {
    if (code.slice(start, at).search(KEYWORD) >= 0) complete = false;
    KEYWORD.lastIndex = at;
    return KEYWORD.exec(code);
  };
  for (let match = next(); match !== null; match = next()) {
    start = at = KEYWORD.lastIndex;
    if (quoted(match.index)) continue;
    /** What stands between the keyword and the current position, without comments. */
    const between = (): string =>
      code
        .slice(start, at)
        .replace(/\/\*[^]*?\*\/|\/\/.*/g, " ")
        .trim();
    skipClause();
    const dynamic = match[0] === "import" && code[at] === "(" && between() === "";
    if (dynamic) {
      at += 1;
      // No expression starts like this, so it is text such as a regular expression.
      if (/^\s*[?:*.)]/.test(code.slice(at, at + 100))) continue;
      skipClause();
    } else {
      if (classic) continue;
      while (code.startsWith("from", at)) {
        at += 4;
        skipClause();
      }
    }
    const words = between();
    // `export` names a file only as `export *` or `export { … }`, followed by `from`.
    if (match[0] === "export" && words !== "" && !/^[*{]/.test(words)) continue;
    const form = dynamic || /\bfrom\b/.test(words) || (match[0] === "import" && words === "");
    const found = form ? take(MODULE_NAME) : null;
    const name = found?.[1] ?? found?.[2];
    const rest = code.slice(at, at + 100);
    // `import("./a" + b)` names no file that can be read here.
    if (name !== undefined && (!dynamic || /^\s*[,)]/.test(rest))) {
      names.push({ to: name, certain: certain(match.index) });
    } else if (dynamic || /^(?:\/[*/]|\\)/.test(rest)) complete = false;
    // A string stands here as an unreadable file name, or as a name inside the braces.
    else if (/^["']/.test(rest)) complete &&= !form && !words.includes("{");
    else if (/^(?:import|export)\b/.test(rest)) complete &&= !words.includes("{");
  }
  return { names, complete };
}

/** Every repetition here and below has a bound, so that hostile input costs linear time. */
const JS_RELATIVE_URL =
  /\bnew\s{1,99}URL\s{0,99}\(\s{0,99}["']([^"'\\\n]{1,2000})["']\s{0,99},\s{0,99}import\.meta\.url\b/g;
const JS_WORKER =
  /\bnew\s{1,99}(?:Shared)?Worker\s{0,99}\(\s{0,99}(?:["']([^"'\\\n]{1,2000})["']|(?=new\s{1,99}URL\s{0,99}\(\s{0,99}["'`/]))/g;
const JS_IMPORT_SCRIPTS = /\bimportScripts\s{0,99}\(\s{0,99}["']([^"'\\\n]{1,2000})["']\s{0,99}\)/g;
/** Calls that begin with text. One that is given a variable builds its path at run time. */
const WORKER_TEXT =
  /\b(?:Shared)?Worker\s{0,99}(?:\/[*/]|\(\s{0,99}(?:["'`/]|new\s{1,99}URL\s{0,99}\(\s{0,99}["'`/]))/g;
const IMPORT_SCRIPTS_TEXT = /\bimportScripts\s{0,99}(?:\/[*/]|\(\s{0,99}["'`/])/g;
const CSS_REFERENCE =
  /(?:@import\s{0,99})?\burl\(\s{0,99}(?:"([^"\\\n]{0,2000})"|'([^'\\\n]{0,2000})'|([^"'()\s\\]{0,2000}))\s{0,99}\)|@import\s{0,99}(?:"([^"\\\n]{0,2000})"|'([^'\\\n]{0,2000})')/gi;

/** What a pattern captured, and whether it accounts for every place that `every` finds. */
function captures(code: Code, pattern: RegExp, every: RegExp): { found: Found[]; all: boolean } {
  const matches = (of: RegExp) => [...code.text.matchAll(of)].filter((m) => !code.quoted(m.index));
  const read = matches(pattern);
  const found = read.flatMap((match) =>
    match
      .slice(1)
      .filter((group) => typeof group === "string")
      .map((to) => ({ to, certain: code.certain(match.index) })),
  );
  return { found, all: read.length === matches(every).length };
}

function scanScript(from: string, code: string, classic: boolean): Scan {
  const text = readCode(code);
  const modules = moduleNames(text, classic);
  const urls = captures(
    text,
    JS_RELATIVE_URL,
    /\bimport\s{0,99}\.\s{0,99}meta\b(?!\s{0,99}\.\s{0,99}(?:env|hot|main)\b)/g,
  );
  const workers = captures(text, JS_WORKER, WORKER_TEXT);
  const scripts = captures(text, JS_IMPORT_SCRIPTS, IMPORT_SCRIPTS_TEXT);
  const isPath = (to: string): boolean => /^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(to);
  return {
    references: [
      ...modules.names.map((n) => ({ ...n, from, use: "module" as const, bare: !isPath(n.to) })),
      // A relative one that ends in a slash is a base for other paths, not a file.
      ...urls.found
        .filter(
          ({ to }) =>
            /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(to) ||
            !/(?:^|\/)\.{0,2}$/.test(to.replace(/[?#].*$/s, "")),
        )
        .map((n) => ({ ...n, from, use: "asset" as const })),
      ...scripts.found.map((n) => ({ ...n, from, use: "script" as const })),
      // A worker's URL is resolved against the page, not against the script that starts it.
      ...workers.found.map((n) => ({ ...n, from: ENTRY, use: "module" as const })),
    ],
    complete: modules.complete && urls.all && workers.all && scripts.all,
    importMap: false,
  };
}

/** Drops comments. Strings and addresses are passed over, because they can hold the same characters. */
function withoutCssComments(source: string): string {
  const token = /["']|\burl\(\s*(?!["'\s])[^)]*\)?|\\[^]|\/\*(?:[^]*?\*\/|[^]*$)/gi;
  let text = "";
  let at = 0;
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    if (/^["']/.test(match[0])) token.lastIndex = readString(source, match.index).end;
    else if (match[0].startsWith("/*")) {
      text += `${source.slice(at, match.index)} `;
      at = token.lastIndex;
    }
  }
  return text + source.slice(at);
}

function scanStyle(from: string, source: string): Scan {
  const css = withoutCssComments(source);
  // Escapes can spell `url`, so they are resolved before counting and never while reading.
  const plain = css.replace(
    /\\(?:([0-9a-f]{1,6})\s?|([^\n]))/gi,
    (_, hex?: string, other?: string) => {
      if (hex === undefined) return other ?? "";
      const point = Number.parseInt(hex, 16);
      return point > 0 && point < 128 ? String.fromCharCode(point) : "?";
    },
  );
  const references = [...css.matchAll(CSS_REFERENCE)].map((match) => ({
    from,
    to: match.slice(1).find((group) => typeof group === "string") ?? "",
    certain: true,
    use: /^@import/i.test(match[0]) ? ("style" as const) : ("asset" as const),
  }));
  const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;
  const places = count(plain, /url\(|@import(?!\s{0,99}url\()|image-set\(/gi);
  return {
    references,
    complete: places === references.length,
    importMap: false,
  };
}

/** The files that an import map names, so that a missing one is still found. */
function scanImportMap(from: string, body: string): Scan {
  const references: Reference[] = [];
  try {
    const { imports } = JSON.parse(body) as { imports?: Record<string, unknown> };
    for (const to of Object.values(imports ?? {})) {
      if (typeof to === "string" && !to.endsWith("/")) {
        references.push({ from, to, use: "module", certain: true });
      }
    }
  } catch {
    // A browser ignores a map that it cannot read. It is incomplete here either way.
  }
  return { references, complete: false, importMap: true };
}

function scanInline(from: string, { type, body }: { type: string; body: string }): Scan {
  if (type === "" || /^(?:text|application)\/(?:x-)?(?:java|ecma|j|live)script/.test(type)) {
    return scanScript(from, body, true);
  }
  if (type === "module") return scanScript(from, body, false);
  if (type === "importmap") return scanImportMap(from, body);
  // Any other type is data, such as a shader. Speculation rules make a browser fetch.
  return { references: [], complete: type !== "speculationrules", importMap: false };
}

/** Relations of a link for which a browser loads nothing. */
const NOT_LOADED =
  /^\s*(?:(?:alternate|author|canonical|dns-prefetch|help|license|me|next|preconnect|prev|search)(?:\s+|$))+$/i;

function useOf(name: string, attributes: Map<string, string>): Use {
  if (name === "script") {
    return /^\s*module\s*$/i.test(attributes.get("type") ?? "") ? "module" : "script";
  }
  if (["iframe", "frame", "embed", "object"].includes(name)) return "page";
  const relation = name === "link" ? (attributes.get("rel") ?? "") : "";
  if (/modulepreload/i.test(relation)) return "module";
  return /stylesheet/i.test(relation) ? "style" : "asset";
}

function scanPage(from: string, html: string): Scan {
  const page = readPage(html);
  const scans: Scan[] = [];
  for (const { name, attributes: raw } of page.tags) {
    const attributes = new Map(
      [...raw].map(([key, value]) => [key, value.replace(/&amp;/g, "&")] as const),
    );
    const loads = LOADING.has(name) && !(name === "link" && NOT_LOADED.test(raw.get("rel") ?? ""));
    const references = [...(loads ? REFERENCE_ATTRIBUTES : []), "background"]
      .flatMap((key) => attributes.get(key) ?? [])
      .map((to) => ({ from, to: to.trim(), use: useOf(name, attributes), certain: true }));
    const complete =
      !(name === "base" && attributes.has("href")) &&
      !(name === "meta" && /refresh/i.test(attributes.get("http-equiv") ?? "")) &&
      !(attributes.get("attributename") ?? "").toLowerCase().includes("href") &&
      !UNREAD_ATTRIBUTES.some((key) => attributes.has(key)) &&
      ![...attributes].some(
        ([key, value]) =>
          CHARACTER_REFERENCE.test(value) &&
          !TEXT_ATTRIBUTES.includes(key) &&
          !(name === "a" && key === "href"),
      );
    scans.push({ references, complete, importMap: false });
    // `style="…"` and SVG attributes such as `fill` can also hold `url(…)`.
    for (const [key, value] of attributes) {
      if (key.startsWith("on")) scans.push(scanScript(from, value, true));
      if (value.includes("(")) scans.push(scanStyle(from, value));
    }
  }
  for (const script of page.scripts) scans.push(scanInline(from, script));
  for (const body of page.styles) scans.push(scanStyle(from, body));
  return {
    references: scans.flatMap((s) => s.references),
    complete: page.complete && scans.every((s) => s.complete),
    importMap: scans.some((s) => s.importMap),
  };
}

/** Whether a file is read in the way in which it is used. Anything else is not understood. */
export function isReadAs(path: string, use: Use): boolean {
  if (use === "asset") return true;
  if (use === "page") return /\.html?$/i.test(path);
  return (use === "style" ? /\.css$/i : /\.m?js$/i).test(path);
}

/** Files that hold references. */
export const isScanned = (path: string): boolean => /\.(?:html?|m?js|css)$/i.test(path);

/** Finds what a file loads, without running it. Paths that a script builds are not seen. */
export function scanFile(from: string, text: string, use: Use): Scan {
  // Signs of an encoding other than UTF-8, in which a browser may see other characters.
  if (["\0", "\u001b"].some((c) => text.includes(c))) {
    return { references: [], complete: false, importMap: false };
  }
  if (/\.m?js$/i.test(from)) return scanScript(from, text, use === "script");
  if (/\.css$/i.test(from)) return scanStyle(from, text);
  return scanPage(from, text);
}
