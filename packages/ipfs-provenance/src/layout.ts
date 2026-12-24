import { ENTRY, isReadAs, isScanned, scanFile, type Use } from "./scan.ts";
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
  | "scan_incomplete"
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

/** Classifies one reference relative to the file that makes it. */
function target(from: string, reference: string): { path: string } | { code: LayoutCode } | null {
  if (reference === "" || /^(?:data:|blob:|about:|#)/i.test(reference)) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(reference)) return { code: "dependency_external" };
  // A leading slash resolves against the gateway host, not the bundle.
  if (reference.startsWith("/")) return { code: "dependency_not_portable" };
  const out = from.split("/").slice(0, -1);
  for (const segment of reference.replace(/[?#].*$/s, "").split("/")) {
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
  const findings = new Map<string, LayoutFinding>();
  const add = (code: LayoutCode, path: string, why: string | null = null): void => {
    findings.set(`${code} ${path}`, { code, path, cause: why });
  };
  const seen = new Set([`page true ${ENTRY}`]);
  const queue: { path: string; use: Use; certain: boolean }[] = [
    { path: ENTRY, use: "page", certain: true },
  ];
  const bare: { path: string; certain: boolean }[] = [];
  let importMap = false;
  // The queue grows while it is read.
  for (const { path, use, certain } of queue) {
    let text: string;
    try {
      const bytes = reader.readFile(root, path);
      if (!isReadAs(path, use)) add("scan_incomplete", path);
      if (!isScanned(path)) continue;
      text = Buffer.from(bytes).toString("utf8");
      if (!Buffer.from(text, "utf8").equals(bytes)) {
        // Not UTF-8, so a browser may see other characters.
        add("scan_incomplete", path);
        continue;
      }
    } catch (error) {
      // What only looks like a reference may be text, so its absence is no fault yet.
      const code = certain ? "dependency_unresolved" : "scan_incomplete";
      add(path === ENTRY ? "entry_unresolved" : code, path, cause(error));
      continue;
    }
    const scan = scanFile(path, text, use);
    if (!scan.complete) add("scan_incomplete", path);
    importMap ||= scan.importMap;
    for (const reference of scan.references) {
      if (reference.bare === true) {
        bare.push({ path, certain: reference.certain });
        continue;
      }
      const found = target(reference.from, reference.to);
      if (found === null) continue;
      if ("code" in found) {
        add(reference.certain ? found.code : "scan_incomplete", path);
        continue;
      }
      // A file can be used in more than one way, and each way reads it differently.
      const key = `${reference.use} ${String(reference.certain)} ${found.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ path: found.path, use: reference.use, certain: reference.certain });
    }
  }
  // Without an import map, a browser refuses a bare module name.
  for (const { path, certain } of importMap ? [] : bare) {
    add(certain ? "dependency_not_portable" : "scan_incomplete", path);
  }
  return [...findings.values()];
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
 * nothing about paths a script builds at run time. `scan_incomplete` is not a fault: it says that a
 * file holds something the scan cannot read, so that a missing file may have gone unseen.
 */
export function checkLayout(reader: VerifiedReader, roots: ReleaseRoots): LayoutFinding[] {
  let findings: LayoutFinding[] = [];
  try {
    const root = reader.lookup(roots.bundleCid);
    if (root.kind === "directory") findings = checkArtwork(reader, roots.bundleCid);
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
