import { readPage } from "./html.ts";
import { decodeUtf8, parseStrictJson } from "./text.ts";
import { IpfsError } from "./errors.ts";
import type { VerifiedReader } from "./resolve.ts";
import { looksLikeZip } from "./zip.ts";

export type LayoutCode =
  | "archive_not_directory"
  | "root_not_directory"
  | "entry_unresolved"
  | "dependency_unresolved"
  | "dependency_external"
  | "dependency_not_portable"
  | "metadata_absent"
  | "metadata_unresolved"
  | "metadata_malformed"
  | "metadata_reference_unresolved"
  | "metadata_ambiguous"
  | "metadata_wrong_release"
  | "metadata_wrong_token"
  | "metadata_wrong_renderer"
  | "metadata_unbound";

export interface LayoutFinding {
  code: LayoutCode;
  path: string;
  /** Underlying read error, when there is one. */
  cause: string | null;
}

export interface ExpectedToken {
  tokenId: string;
  /** From the `Minted` event. Null when it is not known, which leaves the token unbound. */
  tokenHash: string | null;
}

export interface ReleaseRoots {
  bundleCid: string;
  metadataCid: string | null;
  /** The contract's `rendererBase`, the only address at which the artwork may be shown. */
  renderer: string;
  tokens: ExpectedToken[];
}

const cause = (error: unknown): string => {
  if (error instanceof IpfsError) return error.code;
  throw error;
};

/** Elements that load what these attributes name. Links that a visitor follows are not among them. */
const LOADING = new Set(
  "script link img image audio video source track iframe embed object use input".split(" "),
);
const REFERENCE_ATTRIBUTES = ["src", "href", "xlink:href", "poster", "data"];
/**
 * `import "x"`, `import … from "x"`, `export … from "x"` and `import("x")`. Every repetition here and
 * below has a bound, so that hostile input costs linear time. Anything longer is not seen.
 */
const JS_REFERENCE =
  /\bimport\s{0,99}(?:\(\s{0,99})?["']([^"']{1,2000})["']|\b(?:import|export)\b[^"'();=/]{0,2000}?(?:(?:\/\*[^*]{0,500}\*\/|\/\/.{0,500}\n)[^"'();=/]{0,500}?){0,4}\bfrom\s{0,99}["']([^"']{1,2000})["']/g;
const JS_RELATIVE_URL =
  /\bnew\s{1,99}URL\s{0,99}\(\s{0,99}["']([^"']{1,2000})["']\s{0,99},\s{0,99}import\.meta\.url/g;
const JS_WORKER = /\bnew\s{1,99}(?:Shared)?Worker\s{0,99}\(\s{0,99}["']([^"']{1,2000})["']/g;
const JS_IMPORT_SCRIPTS = /\bimportScripts\s{0,99}\(\s{0,99}["']([^"']{1,2000})["']/g;
const CSS_REFERENCE =
  /url\(\s{0,99}(?:"([^"]{0,2000})"|'([^']{0,2000})'|([^"')\s]{1,2000}))\s{0,99}\)|@import\s{1,99}(?:"([^"]{0,2000})"|'([^']{0,2000})')/gi;

const captures = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].flatMap((m) => m.slice(1).filter((g) => typeof g === "string"));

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

/** A reference and the file it is resolved against. */
interface Reference {
  from: string;
  to: string;
}

const ENTRY = "index.html";

function scriptReferences(from: string, code: string): Reference[] {
  const text = withoutComments(code);
  const own = [
    // A bare module name such as "three" needs an import map, so it never names a bundle file.
    ...captures(text, JS_REFERENCE).map((r) =>
      /^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(r) ? r : `/${r}`,
    ),
    // A relative one that ends in a slash is a base for other paths, not a file.
    ...captures(text, JS_RELATIVE_URL).filter(
      (to) =>
        /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(to) ||
        !/(?:^|\/)\.{0,2}$/.test(to.replace(/[?#].*$/s, "")),
    ),
    ...captures(text, JS_IMPORT_SCRIPTS),
  ].map((to) => ({ from, to }));
  // A worker's URL is resolved against the page, not against the script that starts it.
  return [...own, ...captures(text, JS_WORKER).map((to) => ({ from: ENTRY, to }))];
}

function references(from: string, text: string): Reference[] {
  if (/\.m?js$/i.test(from)) return scriptReferences(from, text);
  const styles = (css: string): Reference[] =>
    captures(css, CSS_REFERENCE).map((to) => ({ from, to }));
  if (/\.css$/i.test(from)) return styles(text);
  const page = readPage(text);
  return [
    ...page.tags.flatMap(({ name, attributes }) =>
      LOADING.has(name)
        ? REFERENCE_ATTRIBUTES.flatMap((key) => {
            const to = attributes.get(key);
            return to === undefined ? [] : [{ from, to: to.trim() }];
          })
        : [],
    ),
    ...page.scripts.flatMap((body) => scriptReferences(from, body)),
    ...page.styles.flatMap(styles),
    // `style="…"` and SVG attributes such as `fill` can also hold `url(…)`.
    ...page.tags.flatMap(({ attributes }) => [...attributes.values()].flatMap(styles)),
  ];
}

/** Classifies one reference relative to the file that makes it. */
function target(from: string, reference: string): { path: string } | { code: LayoutCode } | null {
  if (reference === "" || /^(?:data:|blob:|#)/i.test(reference)) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(reference)) return { code: "dependency_external" };
  // A leading slash resolves against the gateway host, not the bundle.
  if (reference.startsWith("/")) return { code: "dependency_not_portable" };
  const out = from.split("/").slice(0, -1);
  for (const segment of reference.replace(/[?#].*$/, "").split("/")) {
    if (segment === "..") {
      if (out.pop() === undefined) return { code: "dependency_not_portable" };
    } else if (segment !== "." && segment !== "") out.push(segment);
  }
  try {
    return { path: decodeURIComponent(out.join("/")) };
  } catch {
    return { code: "dependency_not_portable" };
  }
}

function checkArtwork(reader: VerifiedReader, root: string): LayoutFinding[] {
  const findings: LayoutFinding[] = [];
  const seen = new Set([ENTRY]);
  const queue = [ENTRY];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    let text: string;
    try {
      const bytes = reader.readFile(root, path);
      if (!/\.(?:html?|m?js|css)$/i.test(path)) continue;
      text = Buffer.from(bytes).toString("utf8");
    } catch (error) {
      const code = path === ENTRY ? "entry_unresolved" : "dependency_unresolved";
      findings.push({ code, path, cause: cause(error) });
      continue;
    }
    for (const { from, to } of references(path, text)) {
      const found = target(from, to);
      if (found === null) continue;
      if ("code" in found) findings.push({ code: found.code, path, cause: null });
      else if (!seen.has(found.path)) {
        seen.add(found.path);
        queue.push(found.path);
      }
    }
  }
  return findings;
}

function checkToken(
  reader: VerifiedReader,
  roots: ReleaseRoots,
  metadataCid: string,
  token: ExpectedToken,
): LayoutFinding[] {
  const path = `${token.tokenId}.json`;
  const finding = (code: LayoutCode, why: string | null = null): LayoutFinding => ({
    code,
    path,
    cause: why,
  });
  let bytes: Uint8Array;
  try {
    bytes = reader.readFile(metadataCid, path);
  } catch (error) {
    return [finding("metadata_unresolved", cause(error))];
  }
  const json = parseStrictJson(decodeUtf8(bytes));
  if (json === null || typeof json["name"] !== "string") return [finding("metadata_malformed")];
  const findings: LayoutFinding[] = [];

  const image = json["image"];
  if (image !== undefined) {
    const match = typeof image === "string" ? /^ipfs:\/\/([^/?#]+)\/?([^?#]*)$/.exec(image) : null;
    if (match === null) findings.push(finding("metadata_reference_unresolved", "not_ipfs"));
    else {
      try {
        reader.readFile(match[1] ?? "", match[2]);
      } catch (error) {
        findings.push(finding("metadata_reference_unresolved", cause(error)));
      }
    }
  }

  // The contract documents animation_url as its renderURL: ?cid=<bundleCID>&hash=<tokenHash>.
  // Parsed the way the renderer does, which takes the first of a repeated parameter.
  const animation = json["animation_url"];
  const parameters = typeof animation === "string" ? URL.parse(animation)?.searchParams : null;
  const all = (name: string): string[] => parameters?.getAll(name) ?? [];
  if (all("cid").length > 1 || all("hash").length > 1) findings.push(finding("metadata_ambiguous"));
  const [cid] = all("cid");
  const [hash] = all("hash");
  if (cid !== undefined && cid !== roots.bundleCid)
    findings.push(finding("metadata_wrong_release"));
  if (typeof animation === "string" && animation.split("?", 1)[0] !== roots.renderer) {
    findings.push(finding("metadata_wrong_renderer"));
  }
  if (hash !== undefined && token.tokenHash !== null && hash !== token.tokenHash) {
    findings.push(finding("metadata_wrong_token"));
  }
  if (cid === undefined || hash === undefined || token.tokenHash === null) {
    findings.push(finding("metadata_unbound"));
  }
  return findings;
}

/**
 * Checks that a release resolves the way the pinned renderer (`<cid>/index.html`) and contract
 * (`<cid>/<tokenId>.json`) read it. Dependencies are found by static scan, so an empty result says
 * nothing about paths a script builds at run time.
 */
export function checkLayout(reader: VerifiedReader, roots: ReleaseRoots): LayoutFinding[] {
  const findings: LayoutFinding[] = [];
  try {
    const root = reader.lookup(roots.bundleCid);
    if (root.kind === "directory") findings.push(...checkArtwork(reader, roots.bundleCid));
    else {
      const zip = looksLikeZip(reader.readFile(roots.bundleCid));
      findings.push({
        code: zip ? "archive_not_directory" : "root_not_directory",
        path: "",
        cause: null,
      });
    }
  } catch (error) {
    findings.push({ code: "entry_unresolved", path: "", cause: cause(error) });
  }
  const { metadataCid } = roots;
  if (metadataCid === null)
    return [...findings, { code: "metadata_absent", path: "", cause: null }];
  return [...findings, ...roots.tokens.flatMap((t) => checkToken(reader, roots, metadataCid, t))];
}
