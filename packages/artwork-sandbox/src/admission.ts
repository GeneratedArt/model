import { readFileSync } from "node:fs";
import { readZip, Reject, type ArchiveLimits } from "@generatedart/ci-receipts";
import {
  bool,
  closed,
  digestOf,
  int,
  list,
  nullable,
  oneOf,
  safeRelativePath,
  SHA256,
  sha256,
  str,
} from "@generatedart/security-policy";

/** `preview` means isolated preview only. No state means that a bundle is safe. */
export type AdmissionState = "rejected" | "quarantined" | "preview";

export type Finding =
  // Rejected: the bytes or the permission are wrong.
  | "REQUEST_INVALID"
  | "ARCHIVE_INVALID"
  | "DIGEST_MISMATCH"
  | "ENTRY_MISSING"
  | "ASSET_DIGEST_MISMATCH"
  | "ASSET_MISSING"
  | "RIGHTS_REVOKED"
  | "RIGHTS_PURPOSE"
  // Quarantined: a person has to decide.
  | "RIGHTS_MISSING"
  | "RIGHTS_EXPIRED"
  | "ASSET_UNDECLARED"
  | "FILE_TYPE_UNKNOWN"
  | "CONTENT_TYPE_MISMATCH"
  | "DEPENDENCY_NOT_REVIEWED"
  | "REMOTE_REFERENCE"
  | "INLINE_SCRIPT"
  | "EMBEDDED_CONTEXT"
  | "FORBIDDEN_API"
  | "NOT_TEXT";

const REJECTS = new Set<Finding>([
  "REQUEST_INVALID",
  "ARCHIVE_INVALID",
  "DIGEST_MISMATCH",
  "ENTRY_MISSING",
  "ASSET_DIGEST_MISMATCH",
  "ASSET_MISSING",
  "RIGHTS_REVOKED",
  "RIGHTS_PURPOSE",
]);

export interface Rights {
  /** Digest of the rights record. Owned by the rights ledger, not by this package. */
  recordDigest: string;
  purpose: string;
  expiresAt: number;
  revoked: boolean;
}

export interface AdmissionRequest {
  expectedDigest: string;
  /** Every file in the bundle, by path. */
  assets: { path: string; digest: string; role: "entry" | "asset" | "dependency" }[];
  rights: Rights | null;
}

export interface Library {
  name: string;
  version: string;
  digest: string;
  /** Digest of the review record. */
  reviewDigest: string;
}

export interface AdmissionReceipt {
  schema: "generatedart.artwork-admission/v1";
  state: AdmissionState;
  findings: { code: Finding; file: number | null }[];
  archiveDigest: string;
  /** Digest over the sorted paths and file digests. */
  bundleDigest: string | null;
  assetMapDigest: string;
  rightsDigest: string | null;
  allowlistDigest: string;
  scannerVersion: string;
  files: number;
  bytes: number;
  at: number;
  digest: string;
}

export interface Admission {
  receipt: AdmissionReceipt;
  /** Present only for `preview`. */
  files: ReadonlyMap<string, Buffer> | null;
}

export const SCANNER_VERSION = "2";
export const ENTRY = "index.html";

/** The product template caps the compressed bundle at 3 MiB. */
export const ARTWORK_LIMITS: ArchiveLimits & { maxArchiveBytes: number } = {
  maxArchiveBytes: 3 * 1024 * 1024,
  maxEntries: 128,
  maxMemberBytes: 8 * 1024 * 1024,
  maxTotalBytes: 24 * 1024 * 1024,
  maxRatio: 100,
};

const rightsShape = closed({
  recordDigest: () => null,
  purpose: () => null,
  expiresAt: () => null,
  revoked: () => null,
});

const requestShape = closed({
  expectedDigest: str(SHA256),
  assets: list(
    closed({
      path: (value) =>
        typeof value === "string" && value.length <= 512 && value.isWellFormed()
          ? null
          : "invalid path",
      digest: str(SHA256),
      role: oneOf("entry", "asset", "dependency"),
    }),
    ARTWORK_LIMITS.maxEntries,
  ),
  rights: nullable(rightsShape),
});
const libraryShape = list(
  closed({
    name: str(/\S/u),
    version: str(/\S/u),
    digest: str(SHA256),
    reviewDigest: str(SHA256),
  }),
  ARTWORK_LIMITS.maxEntries,
);

const starts = (...bytes: number[]) => {
  const magic = Buffer.from(bytes);
  return (b: Buffer) => b.subarray(0, magic.length).equals(magic);
};
/** SVG is left out on purpose: it is an active document type. */
export const FILE_TYPES: Record<string, { mime: string; magic?: (b: Buffer) => boolean }> = {
  html: { mime: "text/html; charset=utf-8" },
  js: { mime: "text/javascript; charset=utf-8" },
  css: { mime: "text/css; charset=utf-8" },
  json: { mime: "application/json" },
  txt: { mime: "text/plain; charset=utf-8" },
  png: { mime: "image/png", magic: starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  jpg: { mime: "image/jpeg", magic: starts(0xff, 0xd8, 0xff) },
  webp: {
    mime: "image/webp",
    magic: (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  },
  woff2: { mime: "font/woff2", magic: starts(0x77, 0x4f, 0x46, 0x32) },
};

export function mimeOf(path: string): string | null {
  const ext = path.split(".").at(-1) ?? "";
  return Object.hasOwn(FILE_TYPES, ext) ? (FILE_TYPES[ext]?.mime ?? null) : null;
}

/**
 * A heuristic that finds honest mistakes and sends them to a person. Script can
 * always be written so that it misses. The browser boundary is the control.
 */
const SCRIPT_APIS =
  /\b(?:fetch|XMLHttpRequest|WebSocket|WebTransport|EventSource|sendBeacon|RTCPeerConnection|Worker|SharedWorker|serviceWorker|importScripts|WebAssembly|localStorage|sessionStorage|indexedDB|caches|showOpenFilePicker|showSaveFilePicker|requestPointerLock|requestFullscreen|eval|Function|execCommand)\b|\bimport\s*\(|\bdocument\s*\.\s*(?:cookie|domain|write)|\bwindow\s*\.\s*open\b|\blocation\b/;
const REMOTE = /(?:\b(?:https?|wss?|ftp|blob|file|javascript):|["'(=]\s*\/\/)/i;
const EMBEDDED =
  /<\s*(?:iframe|frame|object|embed|base|form|portal|fencedframe|meta\s[^>]*http-equiv)\b/i;
const INLINE = /<script(?![^>]*\ssrc\s*=)[^>]*>|\son[a-z]+\s*=/i;

function scan(path: string, data: Buffer): Finding[] {
  const ext = path.split(".").at(-1) ?? "";
  const type = Object.hasOwn(FILE_TYPES, ext) ? FILE_TYPES[ext] : undefined;
  if (!type) return ["FILE_TYPE_UNKNOWN"];
  if (type.magic) return type.magic(data) ? [] : ["CONTENT_TYPE_MISMATCH"];
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return ["NOT_TEXT"];
  }
  if (text.includes("\0")) return ["NOT_TEXT"];
  const found: Finding[] = [];
  if (ext === "txt") return found;
  if (REMOTE.test(text)) found.push("REMOTE_REFERENCE");
  if (ext === "html") {
    if (EMBEDDED.test(text)) found.push("EMBEDDED_CONTEXT");
    if (INLINE.test(text)) found.push("INLINE_SCRIPT");
  }
  if (ext === "js" && SCRIPT_APIS.test(text)) found.push("FORBIDDEN_API");
  return found;
}

export function bundleDigest(files: ReadonlyMap<string, Buffer>): string {
  return digestOf([...files].map(([path, data]) => [path, sha256(data)]).sort(byPath));
}
const byPath = (a: string[], b: string[]) => ((a[0] ?? "") < (b[0] ?? "") ? -1 : 1);

export function loadLibraries(
  file: URL | string = new URL("../dependencies.json", import.meta.url),
): Library[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      !closed({
        schema: oneOf("generatedart.artwork-dependencies/v1"),
        "note?": str(),
        libraries: libraryShape,
      })(parsed, "allowlist")
    )
      return (parsed as { libraries: Library[] }).libraries;
  } catch {
    // Host paths and malformed contents stay out of public errors.
  }
  throw new Error("invalid artwork dependency list");
}

/** Static intake. Nothing in the bundle is executed, rendered or written to disk. */
export function admit(
  archive: Buffer,
  request: AdmissionRequest,
  opts: { now: number; libraries?: readonly Library[] },
): Admission {
  const libraries = opts.libraries ?? loadLibraries();
  if (libraryShape(libraries, "allowlist")) throw new Error("invalid artwork dependency list");
  const findings: AdmissionReceipt["findings"] = [];
  const add = (code: Finding, file: number | null = null) => findings.push({ code, file });
  const archiveDigest = sha256(archive);
  let files: Map<string, Buffer> | null = null;

  const at = Number.isSafeInteger(opts.now) && opts.now >= 0 ? opts.now : null;
  const valid = !requestShape(request, "request") && at !== null;
  if (!valid) add("REQUEST_INVALID");
  else if (archiveDigest !== request.expectedDigest) add("DIGEST_MISMATCH");
  else {
    try {
      if (archive.length > ARTWORK_LIMITS.maxArchiveBytes)
        throw new Reject("ARCHIVE_LIMIT", "archive");
      files = readZip(archive, ARTWORK_LIMITS);
    } catch (error) {
      if (!(error instanceof Reject)) throw error;
      add("ARCHIVE_INVALID");
    }
  }

  const rights = valid ? request.rights : null;
  if (valid) {
    if (!rights || typeof rights.recordDigest !== "string" || !SHA256.test(rights.recordDigest))
      add("RIGHTS_MISSING");
    else for (const problem of rightsProblems(rights, opts.now)) add(problem);
  }

  if (files) {
    const declared = new Map(request.assets.map((a) => [a.path, a]));
    const reviewed = new Set(libraries.map((l) => l.digest));
    const names = [...files.keys()].sort();
    if (!files.has(ENTRY) || declared.get(ENTRY)?.role !== "entry") add("ENTRY_MISSING");
    if (
      declared.size !== request.assets.length ||
      request.assets.some((a) => safeRelativePath(a.path) === null || !files.has(a.path))
    )
      add("ASSET_MISSING");
    names.forEach((path, index) => {
      const data = files.get(path) ?? Buffer.alloc(0);
      const asset = declared.get(path);
      const digest = sha256(data);
      if (!asset) add("ASSET_UNDECLARED", index);
      else if (asset.digest !== digest) add("ASSET_DIGEST_MISMATCH", index);
      const dependency = asset?.role === "dependency" || path.startsWith("vendor/");
      if (dependency && mimeOf(path) === FILE_TYPES["js"]?.mime && reviewed.has(digest)) return;
      if (dependency) add("DEPENDENCY_NOT_REVIEWED", index);
      for (const code of scan(path, data)) add(code, index);
    });
  }

  const state: AdmissionState = findings.some((f) => REJECTS.has(f.code))
    ? "rejected"
    : findings.length > 0
      ? "quarantined"
      : "preview";
  // Paths come from the bundle, so findings carry an index and never a name.
  const body = {
    schema: "generatedart.artwork-admission/v1" as const,
    state,
    findings,
    archiveDigest,
    bundleDigest: files ? bundleDigest(files) : null,
    assetMapDigest: digestOf(
      valid ? request.assets.map((a) => [a.path, a.digest, a.role]).sort(byPath) : [],
    ),
    rightsDigest:
      rights && typeof rights.recordDigest === "string" && SHA256.test(rights.recordDigest)
        ? rights.recordDigest
        : null,
    allowlistDigest: digestOf(libraries.map((l) => [l.name, l.version, l.digest, l.reviewDigest])),
    scannerVersion: SCANNER_VERSION,
    files: files?.size ?? 0,
    bytes: files ? [...files.values()].reduce((n, b) => n + b.length, 0) : 0,
    at: at ?? 0,
  };
  const receipt: AdmissionReceipt = { ...body, digest: digestOf(body) };
  return { receipt, files: state === "preview" ? files : null };
}

/**
 * The host's own record of what it admitted. A receipt's digest has no key, so
 * anybody can make a consistent one. Only a receipt that this register added
 * counts, and it is looked up by digest instead of being accepted from a caller.
 */
export class AdmissionRegister {
  readonly #receipts = new Map<string, AdmissionReceipt>();

  /** Runs the intake and remembers the result. */
  admit(...args: Parameters<typeof admit>): Admission {
    const admission = admit(...args);
    this.#receipts.set(admission.receipt.digest, structuredClone(admission.receipt));
    return admission;
  }

  /**
   * True when this register admitted exactly these bytes and the rights record
   * it relied on still permits a preview now. `rights` is read from the rights
   * ledger at the time of use, so a withdrawal takes effect.
   */
  covers(
    digest: string,
    files: ReadonlyMap<string, Buffer>,
    rights: Rights | null,
    now: number,
  ): boolean {
    const receipt = this.#receipts.get(digest);
    return (
      receipt?.state === "preview" &&
      rights !== null &&
      !rightsShape(rights, "rights") &&
      rights.recordDigest === receipt.rightsDigest &&
      rightsProblems(rights, now).length === 0 &&
      receipt.bundleDigest === bundleDigest(files)
    );
  }
}

function rightsProblems(rights: Rights, now: number): Finding[] {
  const out: Finding[] = [];
  if (bool(rights.revoked, "revoked") || rights.revoked) out.push("RIGHTS_REVOKED");
  if (rights.purpose !== "isolated-preview") out.push("RIGHTS_PURPOSE");
  if (int()(now, "now") || int()(rights.expiresAt, "expiresAt") || now >= rights.expiresAt)
    out.push("RIGHTS_EXPIRED");
  return out;
}
