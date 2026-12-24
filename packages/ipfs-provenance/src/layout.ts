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
  | "metadata_wrong_release"
  | "metadata_wrong_token"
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
  tokens: ExpectedToken[];
}

const cause = (error: unknown): string => {
  if (error instanceof IpfsError) return error.code;
  throw error;
};

const HTML_REFERENCE =
  /<(?:script|link|img|audio|video|source|iframe)\b[^>]*?\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const JS_REFERENCE =
  /\b(?:import|export)\b[^"'();]*?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g;
const CSS_REFERENCE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi;
const SCRIPT_BODY = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;

const captures = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].flatMap((m) => m.slice(1).filter((g) => typeof g === "string"));

/** A bare module name such as "three" needs an import map, so it never names a bundle file. */
const moduleReferences = (text: string): string[] =>
  captures(text, JS_REFERENCE).map((r) => (/^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(r) ? r : `/${r}`));

function references(path: string, text: string): string[] {
  if (/\.m?js$/i.test(path)) return moduleReferences(text);
  if (/\.css$/i.test(path)) return captures(text, CSS_REFERENCE);
  const html = text.replace(/<!--[\s\S]*?-->/g, "");
  return [
    ...captures(html, HTML_REFERENCE),
    ...captures(html, SCRIPT_BODY).flatMap(moduleReferences),
    ...captures(html, CSS_REFERENCE),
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
  const seen = new Set(["index.html"]);
  const queue = ["index.html"];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    let text: string;
    try {
      const bytes = reader.readFile(root, path);
      if (!/\.(?:html?|m?js|css)$/i.test(path)) continue;
      text = Buffer.from(bytes).toString("utf8");
    } catch (error) {
      const code = path === "index.html" ? "entry_unresolved" : "dependency_unresolved";
      findings.push({ code, path, cause: cause(error) });
      continue;
    }
    for (const reference of references(path, text)) {
      const found = target(path, reference);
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
  const animation = json["animation_url"];
  const query = typeof animation === "string" ? /\?([^#]*)/.exec(animation)?.[1] : undefined;
  const parameters = new Map(
    (query ?? "").split("&").map((pair): [string, string] => {
      const at = pair.indexOf("=");
      return at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
  const cid = parameters.get("cid");
  const hash = parameters.get("hash");
  if (cid !== undefined && cid !== roots.bundleCid)
    findings.push(finding("metadata_wrong_release"));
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
