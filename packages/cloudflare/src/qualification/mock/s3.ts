import { type JsonObject, text } from "./json.ts";
import type { TransportResponse } from "./ports.ts";
import type { Store } from "./store.ts";

export type S3Operation = "s3.buckets.list" | "s3.objects.list" | "s3.objects.head";

export interface S3Call {
  readonly operation: S3Operation;
  readonly bucket: string;
  readonly key: string;
}

const LIST_ARGUMENTS: Readonly<Record<string, RegExp>> = {
  "list-type": /^2$/u,
  "continuation-token": /^.{1,1024}$/u,
  "max-keys": /^(?:0|[1-9]\d{0,3})$/u,
  "encoding-type": /^url$/u,
  "start-after": /^.{1,1024}$/u,
  delimiter: /^\/$/u,
  prefix: /^.{0,1024}$/u,
};

/** Only metadata reads exist here. Anything that returns or changes object bytes is refused. */
export function matchS3(method: string, path: string): S3Call | undefined {
  if (method === "GET" && path === "/")
    return { operation: "s3.buckets.list", bucket: "", key: "" };
  const match = /^\/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])(?:\/(.*))?$/u.exec(path);
  const bucket = match?.[1];
  if (bucket === undefined) return undefined;
  const rest = match?.[2] ?? "";
  if (method === "GET" && rest === "") return { operation: "s3.objects.list", bucket, key: "" };
  if (method !== "HEAD" || rest === "") return undefined;
  try {
    return { operation: "s3.objects.head", bucket, key: decodeURIComponent(rest) };
  } catch {
    return undefined;
  }
}

export function checkS3Arguments(
  call: S3Call,
  query: Readonly<Record<string, string>>,
): string | undefined {
  if (call.operation === "s3.objects.list" && query["list-type"] !== "2") return "query.list-type";
  for (const [name, value] of Object.entries(query)) {
    if (call.operation !== "s3.objects.list" || LIST_ARGUMENTS[name]?.test(value) !== true) {
      return `query.${name}`;
    }
  }
  return undefined;
}

export interface S3Options {
  readonly age: number;
  readonly repeatFirstPage: boolean;
  readonly cycle: boolean;
  readonly drop: number;
  readonly extra: readonly JsonObject[];
}

export function serveS3(
  store: Store,
  account: string,
  call: S3Call,
  query: Readonly<Record<string, string>>,
  options: S3Options,
): TransportResponse {
  if (call.operation === "s3.buckets.list") {
    const buckets = store.list("r2_bucket", account, "", options.age).map(({ document }) => {
      const name = escapeXml(text(document, "name") ?? "");
      return `<Bucket><Name>${name}</Name><CreationDate>${text(document, "creation_date") ?? ""}</CreationDate></Bucket>`;
    });
    return xml(
      `<ListAllMyBucketsResult><Buckets>${buckets.join("")}</Buckets></ListAllMyBucketsResult>`,
    );
  }
  const bucket = store.read(
    { kind: "r2_bucket", account, parent: "", key: call.bucket },
    options.age,
  );
  if (call.operation === "s3.objects.head") {
    const object = store.read(
      { kind: "r2_object", account, parent: call.bucket, key: call.key },
      options.age,
    );
    // A HEAD response has no body, so a caller cannot tell a missing bucket from a missing key.
    if (bucket === undefined || object === undefined) return { status: 404, headers: {}, body: "" };
    const { document } = object;
    const metadata = document["metadata"];
    return {
      status: 200,
      headers: {
        "content-length": JSON.stringify(document["size"]),
        "content-type": text(document, "content_type") ?? "application/octet-stream",
        etag: `"${text(document, "etag") ?? ""}"`,
        "last-modified": new Date(text(document, "last_modified") ?? "").toUTCString(),
        "x-amz-storage-class": text(document, "storage_class") ?? "STANDARD",
        ...(typeof metadata === "object" && metadata !== null
          ? Object.fromEntries(
              Object.entries(metadata).map(([key, value]) => [
                `x-amz-meta-${key}`,
                typeof value === "string" ? value : "",
              ]),
            )
          : {}),
      },
      body: "",
    };
  }
  if (bucket === undefined) {
    return s3Error(404, "NoSuchBucket", "The specified bucket does not exist.");
  }
  return listObjects(store, account, call.bucket, query, options);
}

function listObjects(
  store: Store,
  account: string,
  bucket: string,
  query: Readonly<Record<string, string>>,
  options: S3Options,
): TransportResponse {
  const prefix = query["prefix"] ?? "";
  const delimiter = query["delimiter"];
  const size = Math.min(Number(query["max-keys"] ?? "1000"), 1000);
  const token = query["continuation-token"];
  let after = query["start-after"] ?? "";
  if (token !== undefined) {
    const decoded = readToken(token, account, bucket, prefix);
    if (decoded === undefined) {
      return s3Error(400, "InvalidArgument", "The continuation token provided is incorrect.");
    }
    if (!options.repeatFirstPage) after = decoded;
  }

  const objects = store
    .list("r2_object", account, bucket, options.age)
    .map(({ document }) => document)
    .concat(options.extra)
    .filter((document) => (text(document, "key") ?? "").startsWith(prefix))
    .sort((a, b) => compareBytes(text(a, "key") ?? "", text(b, "key") ?? ""));

  // One entry per object, or per folder when a delimiter folds objects together.
  const entries: { readonly name: string; readonly last: string; readonly object?: JsonObject }[] =
    [];
  for (const object of objects) {
    const key = text(object, "key") ?? "";
    const cut = delimiter === undefined ? -1 : key.indexOf(delimiter, prefix.length);
    const folder = cut === -1 ? undefined : key.slice(0, cut + 1);
    if (folder === undefined) entries.push({ name: key, last: key, object });
    else if (entries.at(-1)?.name === folder) entries.splice(-1, 1, { name: folder, last: key });
    else entries.push({ name: folder, last: key });
  }
  const remaining = entries.filter((entry) => compareBytes(entry.last, after) > 0);
  const page = remaining.slice(0, size);
  const truncated = size > 0 && remaining.length > page.length;
  const shown = page.slice(0, Math.max(0, page.length - options.drop));
  const last = page.at(-1)?.last ?? "";
  const nextToken =
    options.cycle && token !== undefined ? token : makeToken(account, bucket, prefix, last);
  const encode = (value: string): string =>
    query["encoding-type"] === "url"
      ? encodeURIComponent(value).replaceAll("%2F", "/")
      : escapeXml(value);

  const contents = shown.flatMap(({ object, name }) =>
    object === undefined
      ? []
      : [
          `<Contents><Key>${encode(name)}</Key><Size>${JSON.stringify(object["size"])}</Size>` +
            `<LastModified>${text(object, "last_modified") ?? ""}</LastModified>` +
            `<ETag>"${text(object, "etag") ?? ""}"</ETag><StorageClass>STANDARD</StorageClass></Contents>`,
        ],
  );
  const folders = shown.flatMap(({ object, name }) =>
    object === undefined
      ? [`<CommonPrefixes><Prefix>${encode(name)}</Prefix></CommonPrefixes>`]
      : [],
  );
  return xml(
    `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name>` +
      `<Prefix>${encode(prefix)}</Prefix><MaxKeys>${String(size)}</MaxKeys>` +
      `<KeyCount>${String(shown.length)}</KeyCount><IsTruncated>${String(truncated)}</IsTruncated>` +
      (query["encoding-type"] === "url" ? "<EncodingType>url</EncodingType>" : "") +
      (truncated ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : "") +
      `${contents.join("")}${folders.join("")}</ListBucketResult>`,
  );
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function makeToken(account: string, bucket: string, prefix: string, last: string): string {
  return Buffer.from(JSON.stringify([account, bucket, prefix, last]), "utf8").toString("base64url");
}

function readToken(
  token: string,
  account: string,
  bucket: string,
  prefix: string,
): string | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 4) return undefined;
    const [forAccount, forBucket, forPrefix, last] = parsed as unknown[];
    if (forAccount !== account || forBucket !== bucket || forPrefix !== prefix) return undefined;
    return typeof last === "string" ? last : undefined;
  } catch {
    return undefined;
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function xml(body: string, status = 200): TransportResponse {
  return {
    status,
    headers: { "content-type": "application/xml" },
    body: `<?xml version="1.0" encoding="UTF-8"?>${body}`,
  };
}

export function s3Error(status: number, code: string, message: string): TransportResponse {
  return xml(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`, status);
}
