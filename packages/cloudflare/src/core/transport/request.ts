import { sha256 } from "@generatedart/contracts";
import { ConnectorError, type HttpRequest, type UploadFile } from "../contracts/index.ts";
import type { ManifestEntry } from "../operations/index.ts";

export const REST_ROOT = "https://api.cloudflare.com/client/v4";
const S3_SUFFIX = ".r2.cloudflarestorage.com";

type Params = Readonly<Record<string, unknown>>;

const SCOPE_VARIABLES: Readonly<Record<string, string>> = {
  account_id: "accountTag",
  zone_id: "zoneTag",
};

/** `account_id` is `accountTag` in GraphQL, `queue_id` is `queueId`. */
const variableName = (placeholder: string): string =>
  SCOPE_VARIABLES[placeholder] ??
  placeholder.replaceAll(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** Fills in the provider IDs that a fixed query declares. A caller cannot set them. */
function variables(document: string, pathIds: Readonly<Record<string, string>>, params: Params) {
  const ids = Object.entries(pathIds)
    .map(([name, id]) => [variableName(name), id] as const)
    .filter(([name]) => new RegExp(`\\$${name}\\b`).test(document));
  if (ids.length === 0) throw refuse("the query is not limited to the target");
  if (ids.some(([name]) => name in params)) throw refuse("a variable is reserved");
  return { ...params, ...Object.fromEntries(ids) };
}

const refuse = (reason: string) => new ConnectorError("invalid_request", reason);

export const placeholders = (path: string): string[] =>
  [...path.matchAll(/\{([a-z_]+)\}/g)].map((match) => match[1] ?? "");

/** One path segment. The characters cannot form another segment, a query or an escape. */
function segment(name: string, value: string | undefined): string {
  if (value === undefined) throw refuse(`no value for ${name}`);
  if (!/^[A-Za-z0-9_.-]{1,255}$/.test(value) || /^\.+$/.test(value)) {
    throw refuse(`unsafe value for ${name}`);
  }
  return value;
}

/** An object key keeps its slashes. Everything else outside RFC 3986's safe set is escaped. */
function objectKey(key: string): string {
  const parts = key.split("/");
  if (!key.isWellFormed() || parts.some((part) => /^\.{0,2}$/.test(part))) {
    throw refuse("unsafe object key");
  }
  const hex = (char: string) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
  return parts.map((part) => encodeURIComponent(part).replace(/[!'()*]/g, hex)).join("/");
}

export interface RequestInput {
  readonly entry: ManifestEntry;
  readonly pathIds: Readonly<Record<string, string>>;
  readonly params: Params;
  /** Paging parameters, chosen by the client and never by a caller. */
  readonly paging?: Params;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly files?: readonly UploadFile[];
}

function multipart(body: Readonly<Record<string, unknown>>, files: readonly UploadFile[]) {
  const fields = Object.entries(body).map(([name, value]) => ({
    head: `Content-Disposition: form-data; name="${name}"\r\nContent-Type: application/json`,
    bytes: Buffer.from(JSON.stringify(value)),
  }));
  const parts = files.map(({ name, contentType, bytes }) => {
    if (!/^[A-Za-z0-9_./-]{1,200}$/.test(name) || !/^[a-z0-9.+/-]{1,100}$/.test(contentType)) {
      throw refuse("unsafe file name or type");
    }
    const head = `Content-Disposition: form-data; name="${name}"; filename="${name}"`;
    return { head: `${head}\r\nContent-Type: ${contentType}`, bytes: Buffer.from(bytes) };
  });
  const all = [...fields, ...parts];
  // The boundary follows from the content, so the same change is always the same request.
  const joined = Buffer.concat(all.flatMap(({ head, bytes }) => [Buffer.from(head), bytes]));
  const boundary = `generatedart-${sha256(joined).slice(7, 47)}`;
  if (joined.includes(boundary)) throw refuse("content contains the boundary");
  const chunks = all.flatMap(({ head, bytes }) => [
    Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`),
    bytes,
    Buffer.from("\r\n"),
  ]);
  return {
    type: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([...chunks, Buffer.from(`--${boundary}--\r\n`)]),
  };
}

function encodeBody({ entry, pathIds, params, body = {}, files = [] }: RequestInput) {
  const { body: allowed, document } = entry;
  if (document !== null) {
    const content = { query: document, variables: variables(document, pathIds, params) };
    return { type: "application/json", body: JSON.stringify(content) };
  }
  const names = Object.keys(body);
  if (allowed === null || allowed.fixed !== null) {
    if (names.length > 0 || files.length > 0) throw refuse("the operation takes no body");
    if (allowed === null) return null;
    return { type: allowed.contentType, body: JSON.stringify(allowed.fixed) };
  }
  if (names.some((name) => !allowed.fields.includes(name))) {
    throw refuse("a body field is not allowed");
  }
  if (allowed.contentType === "multipart/form-data") return multipart(body, files);
  if (files.length > 0) throw refuse("the operation takes no files");
  return { type: allowed.contentType, body: JSON.stringify(body) };
}

/** The exact request for an operation. Host, path and method come only from the manifest. */
export function buildRequest(input: RequestInput): HttpRequest {
  const { entry, pathIds, params, paging = {} } = input;
  const { descriptor } = entry;
  const { transport, method, path } = descriptor;
  if (method === null || path === null) throw refuse("a local operation sends nothing");

  const query = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...params, ...paging })) {
    const inPath = transport === "s3" && name === "object_key";
    if (transport !== "graphql" && !inPath) query.set(name, String(value));
  }
  let root = REST_ROOT;
  let filled = "/graphql";
  if (transport !== "graphql") {
    filled = path.replaceAll(/\{([a-z_]+)\}/g, (_, name: string) =>
      transport === "s3" && name === "object_key"
        ? objectKey(String(params["object_key"]))
        : segment(name, pathIds[name]),
    );
  }
  if (transport === "s3") {
    const account = segment("account_id", pathIds["account_id"]);
    if (!/^[0-9a-z]+$/.test(account)) throw refuse("unsafe value for account_id");
    root = `https://${account}${S3_SUFFIX}`;
    if (entry.paging !== null) query.set("list-type", "2");
  }
  // S3 signatures need %20 where form encoding writes a plus sign.
  const search = query.toString().replaceAll("+", "%20");
  const url = `${root}${filled}${search === "" ? "" : `?${search}`}`;
  if (new URL(url).href !== url) throw refuse("the address is not in its normal form");

  const encoded = encodeBody(input);
  return {
    ...{ method, url, body: encoded?.body ?? null },
    headers: {
      accept: transport === "s3" ? "application/xml" : "application/json",
      ...(encoded === null ? {} : { "content-type": encoded.type }),
    },
  };
}
