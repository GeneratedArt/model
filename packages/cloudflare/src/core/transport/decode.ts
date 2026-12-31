import { decodeUtf8, isPlainObject } from "@generatedart/contracts";
import { ConnectorError, type ErrorCode } from "../contracts/index.ts";
import type { ManifestEntry } from "../operations/index.ts";

/** One answer of the provider, before paging. */
export interface Page {
  /** The whole result, or for a list its items. */
  readonly data: unknown;
  /** Token of the next page. Null at the end, and for numbered pages. */
  readonly next: string | null;
  readonly total: number | null;
  readonly totalPages: number | null;
  /** Set when the provider sent data together with errors. */
  readonly incomplete: string | null;
}

const malformed = (what: string) => new ConnectorError("malformed_response", what);

const at = (value: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>((part, key) => (isPlainObject(part) ? part[key] : undefined), value);

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

function parseJson(bytes: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8(bytes));
  } catch {
    throw malformed("not valid JSON");
  }
  if (!isPlainObject(value)) throw malformed("not an object");
  return value;
}

/** The provider's numeric codes. Its messages can hold names and IDs, so they are dropped. */
function providerCodes(errors: unknown): string {
  const codes = (Array.isArray(errors) ? errors : [])
    .map((error) => (isPlainObject(error) ? count(error["code"]) : null))
    .filter((code) => code !== null)
    .slice(0, 5);
  return codes.length === 0 ? "" : `, provider codes ${codes.join(" ")}`;
}

const STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  408: "provider_unavailable",
  409: "conflict",
  429: "rate_limited",
};

/** The error for an HTTP status, or null for success. */
export function statusError(
  status: number,
  body: Uint8Array,
  retryAfterMs: number | null,
): ConnectorError | null {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) return new ConnectorError("redirect_refused", `${status}`);
  let codes = "";
  try {
    codes = providerCodes(parseJson(body)["errors"]);
  } catch {
    // An error page from a proxy is not JSON. The status is enough.
  }
  const code =
    STATUS_CODES[status] ?? (status >= 500 ? "provider_unavailable" : "provider_rejected");
  return new ConnectorError(code, `status ${status}${codes}`, retryAfterMs);
}

function decodeRest(entry: ManifestEntry, bytes: Uint8Array): Page {
  const envelope = parseJson(bytes);
  if (typeof envelope["success"] !== "boolean" || !Array.isArray(envelope["errors"])) {
    throw malformed("not the provider's envelope");
  }
  if (!envelope["success"]) {
    throw new ConnectorError(
      "provider_rejected",
      `refused with a success status${providerCodes(envelope["errors"])}`,
    );
  }
  const isList = entry.descriptor.pagination.mode !== "single";
  const result = envelope["result"];
  if (result === undefined) throw malformed("no result");
  const data = isList && entry.itemsAt !== "" ? at(result, entry.itemsAt) : result;
  if (isList && !Array.isArray(data)) throw malformed("no list where one was expected");
  const nextAt = entry.paging?.nextAt ?? null;
  const next = nextAt === null ? null : (at(envelope, nextAt) ?? null);
  if (next !== null && (typeof next !== "string" || next.length > 6144)) {
    throw malformed("unusable page token");
  }
  return {
    data,
    next: next === "" ? null : next,
    total: count(at(envelope, "result_info.total_count")),
    totalPages: count(at(envelope, "result_info.total_pages")),
    incomplete:
      envelope["errors"].length > 0
        ? "the provider reported errors"
        : // Such as a build log that was cut. While there is a next page, the rest may be there.
          isList && (next === null || next === "") && at(result, "truncated") === true
          ? "the provider cut the list"
          : null,
  };
}

function decodeGraphql(bytes: Uint8Array): Page {
  const envelope = parseJson(bytes);
  const errors = envelope["errors"] ?? [];
  if (
    !Array.isArray(errors) ||
    !errors.every(
      (error: unknown) =>
        isPlainObject(error) && typeof error["message"] === "string" && error["message"].length > 0,
    )
  )
    throw malformed("unusable errors");
  const data = envelope["data"] ?? null;
  if (data === null) {
    if (errors.length === 0) throw malformed("neither data nor errors");
    const has = (code: string) => errors.some((error) => at(error, "extensions.code") === code);
    // The provider also says with a success status that the query budget is used up.
    const code = has("authz") ? "forbidden" : has("budget") ? "rate_limited" : "provider_rejected";
    throw new ConnectorError(code, "the query failed");
  }
  if (!isPlainObject(data)) throw malformed("query data is not an object");
  const incomplete = errors.length === 0 ? null : "the provider answered only part of the query";
  return { data, next: null, total: null, totalPages: null, incomplete };
}

interface Element {
  readonly name: string;
  readonly children: Element[];
  text: string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" },
};

const unescape = (text: string) =>
  text.replaceAll(/&([^;&]{0,10};?)/g, (_, body: string) => {
    const name = body.slice(0, -1);
    const number = /^#(?:x([0-9a-f]{1,6})|(\d{1,7}))$/i.exec(name);
    const code =
      number === null ? NaN : parseInt(number[1] ?? number[2] ?? "", number[1] ? 16 : 10);
    const valid =
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 32 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff);
    const char =
      number === null
        ? Object.hasOwn(ENTITIES, name)
          ? ENTITIES[name]
          : undefined
        : valid
          ? String.fromCodePoint(code)
          : undefined;
    if (!body.endsWith(";") || char === undefined) throw malformed("unknown XML entity");
    return char;
  });

/**
 * Reads the small part of XML that S3 lists use: elements, attributes that are ignored, and
 * text. Declarations of any kind are refused, so nothing can be defined or fetched.
 */
export function parseXml(text: string): Element {
  const top: Element = { name: "", children: [], text: "" };
  const open = [top];
  const token = /<\?xml[^<>]*\?>|<(\/?)([A-Za-z][\w.-]*)((?:\s[^<>]*?)?)(\/?)>|([^<]+)/gy;
  while (token.lastIndex < text.length) {
    const start = token.lastIndex;
    const match = token.exec(text);
    const parent = open.at(-1);
    if (match === null || parent === undefined || open.length > 20) throw malformed("bad XML");
    const [whole, closing, name, , empty, content] = match;
    if (whole.startsWith("<?")) {
      if (start !== 0) throw malformed("bad XML");
    } else if (content !== undefined) {
      if (parent === top && content.trim() !== "") throw malformed("bad XML");
      parent.text += unescape(content);
    } else if (closing === "/") {
      if (parent.name !== name) throw malformed("bad XML");
      open.pop();
    } else {
      const element: Element = { name: name ?? "", children: [], text: "" };
      parent.children.push(element);
      if (empty !== "/") open.push(element);
    }
  }
  const [root] = top.children;
  if (open.length !== 1 || root === undefined || top.children.length !== 1) {
    throw malformed("bad XML");
  }
  return root;
}

function decodeS3List(bytes: Uint8Array, bucket: string, prefix: string): Page {
  let root: Element;
  try {
    root = parseXml(decodeUtf8(bytes));
  } catch {
    throw malformed("not a valid S3 list");
  }
  const child = (element: Element, name: string) => {
    const matches = element.children.filter((one) => one.name === name);
    if (matches.length > 1 || (matches[0]?.children.length ?? 0) > 0)
      throw malformed("ambiguous S3 list field");
    return matches[0]?.text ?? null;
  };
  const truncated = child(root, "IsTruncated");
  const namedBucket = child(root, "Name");
  const listedPrefix = child(root, "Prefix");
  if (
    root.name !== "ListBucketResult" ||
    (namedBucket !== null && namedBucket !== bucket) ||
    (listedPrefix !== null && listedPrefix !== prefix) ||
    (truncated !== "true" && truncated !== "false")
  ) {
    throw malformed("not a valid S3 list");
  }
  const next = child(root, "NextContinuationToken");
  if ((truncated === "true") !== (next !== null && next !== "") || (next?.length ?? 0) > 6144) {
    throw malformed("the list ends without saying so");
  }
  const data = root.children
    .filter(({ name }) => name === "Contents")
    .map((element) => {
      const size = child(element, "Size") ?? "";
      const key = child(element, "Key");
      if (key === null || !key.startsWith(prefix) || !/^\d{1,15}$/.test(size))
        throw malformed("not a valid S3 object");
      const [etag, lastModified] = [child(element, "ETag"), child(element, "LastModified")];
      return { key, size: Number(size), etag, lastModified };
    });
  return { data, next, total: null, totalPages: null, incomplete: null };
}

function decodeS3Head(headers: Readonly<Record<string, string>>): Page {
  const size = headers["content-length"] ?? "";
  if (!/^\d{1,15}$/.test(size)) throw malformed("no object size");
  const data = {
    size: Number(size),
    etag: headers["etag"] ?? null,
    lastModified: headers["last-modified"] ?? null,
    contentType: headers["content-type"] ?? null,
  };
  return { data, next: null, total: null, totalPages: null, incomplete: null };
}

/** Decodes an answer with a success status. */
export function decode(
  entry: ManifestEntry,
  headers: Readonly<Record<string, string>>,
  bytes: Uint8Array,
  s3Scope?: { readonly bucket: string; readonly prefix: string },
): Page {
  const { transport, method } = entry.descriptor;
  if (transport === "graphql") return decodeGraphql(bytes);
  if (transport === "rest") return decodeRest(entry, bytes);
  if (method === "HEAD") {
    if (bytes.length > 0) throw malformed("unexpected object body");
    return decodeS3Head(headers);
  }
  if (s3Scope === undefined || s3Scope.prefix === "") throw malformed("missing list scope");
  return decodeS3List(bytes, s3Scope.bucket, s3Scope.prefix);
}
