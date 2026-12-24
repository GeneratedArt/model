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

/**
 * Drops comments that begin a line, up to the first place where telling a comment from a string or a
 * template needs a full parser. After that nothing is dropped, because a wrong guess would hide an
 * import that a browser loads.
 */
function withoutComments(code: string): string {
  const next = /^[ \t]{0,200}\/\/.*$|^[ \t]{0,200}\/\*|`|\\\r?\n|\/\*/gm;
  let out = "";
  let at = 0;
  for (let match = next.exec(code); match !== null; match = next.exec(code)) {
    const [text] = match;
    const lineComment = text.trimStart().startsWith("//");
    const atLineStart =
      match.index === 0 || /[\n\r\u2028\u2029]/.test(code.charAt(match.index - 1));
    if (!lineComment && !(atLineStart && text.endsWith("/*"))) break;
    const end = lineComment ? match.index + text.length : code.indexOf("*/", next.lastIndex) + 2;
    if (end < match.index + text.length) break;
    out += code.slice(at, match.index);
    at = next.lastIndex = end;
  }
  return out + code.slice(at);
}

/** Space, comments and the names in an import list. A string or another keyword ends it. */
const CLAUSE =
  /(?:\s|\/\*[^]{0,2000}?\*\/|\/\/.*|[*{},]|(?!(?:import|export|from)\b)[\p{ID_Continue}$]+)*/uy;
const MODULE_NAME = /(["'])((?:(?!\1)[^\\\n])*)\1/y;

/**
 * Reads the `import` and `export` forms that name a file. Each stretch of code is passed once, so the
 * cost is linear. The same words in strings and comments are skipped where what follows them cannot
 * be such a form. A classic script can hold only `import(…)`.
 */
function moduleNames(code: string, classic: boolean): { names: string[]; complete: boolean } {
  const names: string[] = [];
  let complete = true;
  const KEYWORD = /(?<![\p{ID_Continue}$]|(?<!\.\.)\.)(?:import|export)(?![\p{ID_Continue}$])/gu;
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const match = pattern.exec(code);
    at += match?.[0].length ?? 0;
    return match;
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
    /** What stands between the keyword and the current position, without comments. */
    const between = (): string =>
      code
        .slice(start, at)
        .replace(/\/\*[^]*?\*\/|\/\/.*/g, " ")
        .trim();
    take(CLAUSE);
    const dynamic = match[0] === "import" && code[at] === "(" && between() === "";
    if (dynamic) {
      at += 1;
      // No expression starts like this, so it is text such as a regular expression.
      if (/^\s*[?:*.)]/.test(code.slice(at, at + 100))) continue;
      take(CLAUSE);
    } else {
      if (classic) continue;
      while (code.startsWith("from", at)) {
        at += 4;
        take(CLAUSE);
      }
    }
    const words = between();
    // `export` names a file only as `export *` or `export { … }`, followed by `from`.
    if (match[0] === "export" && words !== "" && !/^[*{]/.test(words)) continue;
    const form = dynamic || /\bfrom\b/.test(words) || (match[0] === "import" && words === "");
    const name = form ? take(MODULE_NAME)?.[2] : undefined;
    const rest = code.slice(at, at + 100);
    // `import("./a" + b)` names no file that can be read here.
    if (name !== undefined && (!dynamic || /^\s*[,)]/.test(rest))) names.push(name);
    else if (dynamic || /^(?:\/[*/]|\\)/.test(rest)) complete = false;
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
  /\bWorker\s{0,99}(?:\/[*/]|\(\s{0,99}(?:["'`/]|new\s{1,99}URL\s{0,99}\(\s{0,99}["'`/]))/g;
const IMPORT_SCRIPTS_TEXT = /\bimportScripts\s{0,99}(?:\/[*/]|\(\s{0,99}["'`/])/g;
const CSS_REFERENCE =
  /(?:@import\s{0,99})?\burl\(\s{0,99}(?:"([^"\\\n]{0,2000})"|'([^'\\\n]{0,2000})'|([^"'()\s\\]{0,2000}))\s{0,99}\)|@import\s{0,99}(?:"([^"\\\n]{0,2000})"|'([^'\\\n]{0,2000})')/gi;

/** What a pattern captured, and whether it accounts for every place that `every` finds. */
function captures(text: string, pattern: RegExp, every: RegExp): { found: string[]; all: boolean } {
  const matches = [...text.matchAll(pattern)];
  const found = matches.flatMap((m) => m.slice(1).filter((g) => typeof g === "string"));
  return { found, all: matches.length === [...text.matchAll(every)].length };
}

function scanScript(from: string, code: string, classic: boolean): Scan {
  const text = withoutComments(code);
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
      ...modules.names.map((to) => ({ from, to, use: "module" as const, bare: !isPath(to) })),
      // A relative one that ends in a slash is a base for other paths, not a file.
      ...urls.found
        .filter(
          (to) =>
            /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(to) ||
            !/(?:^|\/)\.{0,2}$/.test(to.replace(/[?#].*$/s, "")),
        )
        .map((to) => ({ from, to, use: "asset" as const })),
      ...scripts.found.map((to) => ({ from, to, use: "script" as const })),
      // A worker's URL is resolved against the page, not against the script that starts it.
      ...workers.found.map((to) => ({ from: ENTRY, to, use: "module" as const })),
    ],
    complete: modules.complete && urls.all && workers.all && scripts.all,
    importMap: false,
  };
}

function scanStyle(from: string, css: string): Scan {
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
      if (typeof to === "string" && !to.endsWith("/")) references.push({ from, to, use: "module" });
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
    const references = [...(LOADING.has(name) ? REFERENCE_ATTRIBUTES : []), "background"]
      .flatMap((key) => attributes.get(key) ?? [])
      .map((to) => ({ from, to: to.trim(), use: useOf(name, attributes) }));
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
  scans.push(...page.scripts.map((script) => scanInline(from, script)));
  scans.push(...page.styles.map((body) => scanStyle(from, body)));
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
