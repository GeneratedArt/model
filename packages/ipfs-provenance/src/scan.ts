import { readPage } from "./html.ts";

/** A reference and the file it is resolved against. */
export interface Reference {
  from: string;
  to: string;
  /** The target is run or displayed, so it can load further files. */
  code: boolean;
}

export interface Scan {
  references: Reference[];
  /** False when something was found that this scan cannot read. A missing file may then be hidden. */
  complete: boolean;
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
/** Forms of `import` and `export` that name no file. */
const NO_FILE =
  /import\s*\.\s*meta\b|export\s+(?:default|const|let|var|function|class|async)\b|export\s*\{[\p{ID_Continue}$\s,]*\}(?!\s*(?:from\b|\/))/uy;

/** Reads every `import` and `export`. Each stretch of code is passed once, so the cost is linear. */
function moduleNames(code: string): { names: string[]; complete: boolean } {
  const names: string[] = [];
  let complete = true;
  const keyword = /(?<![\p{ID_Continue}$.])(?:import|export)(?![\p{ID_Continue}$])/gu;
  const take = (pattern: RegExp, at: number): RegExpExecArray | null => {
    pattern.lastIndex = at;
    return pattern.exec(code);
  };
  for (let match = keyword.exec(code); match !== null; match = keyword.exec(code)) {
    if (take(NO_FILE, match.index) !== null) continue;
    let at = keyword.lastIndex;
    at += take(CLAUSE, at)?.[0].length ?? 0;
    if (match[0] === "import" && code[at] === "(") at += 1;
    else if (code.startsWith("from", at)) at += 4;
    else if (match[0] === "export") at = code.length;
    at += take(CLAUSE, at)?.[0].length ?? 0;
    const name = take(MODULE_NAME, at)?.[2];
    if (name === undefined) complete = false;
    else names.push(name);
    keyword.lastIndex = Math.max(keyword.lastIndex, Math.min(at, code.length));
  }
  return { names, complete };
}

/** Every repetition here and below has a bound, so that hostile input costs linear time. */
const JS_RELATIVE_URL =
  /\bnew\s{1,99}URL\s{0,99}\(\s{0,99}["']([^"'\\\n]{1,2000})["']\s{0,99},\s{0,99}import\.meta\.url\b/g;
const JS_WORKER =
  /\bnew\s{1,99}(?:Shared)?Worker\s{0,99}\(\s{0,99}(?:["']([^"'\\\n]{1,2000})["']|(?=new\s{1,99}URL\b))/g;
const JS_IMPORT_SCRIPTS = /\bimportScripts\s{0,99}\(\s{0,99}["']([^"'\\\n]{1,2000})["']\s{0,99}\)/g;
const CSS_REFERENCE =
  /(?:@import\s{0,99})?\burl\(\s{0,99}(?:"([^"\\\n]{0,2000})"|'([^'\\\n]{0,2000})'|([^"'()\s\\]{0,2000}))\s{0,99}\)|@import\s{0,99}(?:"([^"\\\n]{0,2000})"|'([^'\\\n]{0,2000})')/gi;

/** What a pattern captured, and whether it accounts for every place that `every` finds. */
function captures(text: string, pattern: RegExp, every: RegExp): { found: string[]; all: boolean } {
  const matches = [...text.matchAll(pattern)];
  const found = matches.flatMap((m) => m.slice(1).filter((g) => typeof g === "string"));
  return { found, all: matches.length === [...text.matchAll(every)].length };
}

function scanScript(from: string, code: string): Scan {
  const text = withoutComments(code);
  const modules = moduleNames(text);
  const urls = captures(text, JS_RELATIVE_URL, /\bimport\s{0,99}\.\s{0,99}meta\b/g);
  const workers = captures(text, JS_WORKER, /\b(?:Shared)?Worker\s{0,99}\(/g);
  const scripts = captures(text, JS_IMPORT_SCRIPTS, /\bimportScripts\b/g);
  const own = [
    // A bare module name such as "three" needs an import map, so it never names a bundle file.
    ...modules.names.map((r) => (/^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(r) ? r : `/${r}`)),
    // A relative one that ends in a slash is a base for other paths, not a file.
    ...urls.found.filter(
      (to) =>
        /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(to) ||
        !/(?:^|\/)\.{0,2}$/.test(to.replace(/[?#].*$/s, "")),
    ),
    ...scripts.found,
  ].map((to) => ({ from, to, code: true }));
  return {
    // A worker's URL is resolved against the page, not against the script that starts it.
    references: [...own, ...workers.found.map((to) => ({ from: ENTRY, to, code: true }))],
    complete: modules.complete && urls.all && workers.all && scripts.all,
  };
}

function scanStyle(from: string, css: string): Scan {
  // Escapes can spell `url`, so they are resolved before counting and never while reading.
  const plain = css.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => {
    const point = Number.parseInt(hex, 16);
    return point > 0 && point < 128 ? String.fromCharCode(point) : "?";
  });
  const references = [...css.matchAll(CSS_REFERENCE)].map((match) => ({
    from,
    to: match.slice(1).find((group) => typeof group === "string") ?? "",
    code: /^@import/i.test(match[0]),
  }));
  const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;
  const places = count(plain, /url\(|@import(?!\s{0,99}url\()|image-set\(/gi);
  return {
    references,
    complete: places === references.length,
  };
}

const join = (scans: Scan[], complete = true): Scan => ({
  references: scans.flatMap((s) => s.references),
  complete: complete && scans.every((s) => s.complete),
});

function scanPage(from: string, html: string): Scan {
  const page = readPage(html);
  const scans: Scan[] = [];
  for (const { name, attributes } of page.tags) {
    const used = [...(LOADING.has(name) ? REFERENCE_ATTRIBUTES : []), "background"].flatMap(
      (key) => attributes.get(key) ?? [],
    );
    const readable =
      !(name === "base" && attributes.has("href")) &&
      !(name === "meta" && /refresh/i.test(attributes.get("http-equiv") ?? "")) &&
      !UNREAD_ATTRIBUTES.some((key) => attributes.has(key)) &&
      ![...used, attributes.get("style") ?? ""].some((value) => CHARACTER_REFERENCE.test(value));
    const code =
      ["script", "iframe", "frame", "embed", "object"].includes(name) ||
      (name === "link" && /stylesheet|modulepreload/i.test(attributes.get("rel") ?? ""));
    const references = used.map((to) => ({ from, to: to.trim(), code }));
    scans.push({ references, complete: readable });
    // `style="…"` and SVG attributes such as `fill` can also hold `url(…)`.
    for (const [key, value] of attributes) {
      if (key.startsWith("on")) scans.push(scanScript(from, value));
      if (value.includes("(")) scans.push(scanStyle(from, value));
    }
  }
  return join(
    [
      ...scans,
      ...page.scripts.map((body) => scanScript(from, body)),
      ...page.styles.map((body) => scanStyle(from, body)),
    ],
    page.complete,
  );
}

/** Files that the scan reads. Any other file that runs or displays something is not understood. */
export const isScanned = (path: string): boolean => /\.(?:html?|m?js|css)$/i.test(path);

/** Finds what a file loads, without running it. Paths that a script builds are not seen. */
export function scanFile(from: string, text: string): Scan {
  // Signs of an encoding other than UTF-8, in which a browser may see other characters.
  if (["\0", "\u001b", "\ufffd"].some((c) => text.includes(c))) {
    return { references: [], complete: false };
  }
  if (/\.m?js$/i.test(from)) return scanScript(from, text);
  if (/\.css$/i.test(from)) return scanStyle(from, text);
  return scanPage(from, text);
}
