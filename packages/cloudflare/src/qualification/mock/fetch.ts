import type { Json } from "./json.ts";
import { MockViolation, type Transport } from "./ports.ts";

const API_HOST = "api.cloudflare.com";
const API_BASE = "/client/v4";
const S3_HOST = /^([0-9a-f]{32})\.r2\.cloudflarestorage\.com$/u;

/**
 * A `fetch` that can only reach the mock. Give it to code that takes `fetch` instead of a
 * `Transport`. Any other host, scheme or port is a violation, and nothing touches the network.
 */
export function asFetch(transport: Transport): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const s3 = S3_HOST.exec(url.hostname)?.[1];
    const rest = url.hostname === API_HOST && url.pathname.startsWith(`${API_BASE}/`);
    if (
      url.protocol !== "https:" ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      !(rest || s3)
    ) {
      throw new MockViolation("network_denied", "url");
    }
    const query: Record<string, string> = {};
    for (const [name, value] of url.searchParams) {
      if (Object.hasOwn(query, name)) throw new MockViolation("repeated_argument", `query.${name}`);
      query[name] = value;
    }
    const response = await transport.send(
      {
        operationId: "fetch",
        method: request.method,
        path: rest ? url.pathname.slice(API_BASE.length) : url.pathname,
        query,
        body: await readBody(request),
        authorization: request.headers.get("authorization") ?? undefined,
        ...(s3 === undefined ? {} : { origin: "s3" as const, accountId: s3 }),
      },
      { signal: request.signal },
    );
    const empty = request.method === "HEAD" || response.status === 204 || response.status === 304;
    return new Response(empty ? null : response.body, {
      status: response.status,
      headers: { ...response.headers },
    });
  };
}

/**
 * Code and settings go up as a form, and nothing else does. The provider also takes one bare
 * script for a PUT. No connector here sends that, so the mock refuses it.
 */
const UPLOAD = /\/workers\/scripts\/[^/]+(?:\/versions|\/settings)?$/u;

async function readBody(request: Request): Promise<Json | undefined> {
  if (request.body === null) return undefined;
  const type = request.headers.get("content-type") ?? "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const bytes: unknown = chunk.value;
      if (!(bytes instanceof Uint8Array)) throw new MockViolation("unexpected_argument", "body");
      length += bytes.byteLength;
      if (length > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new MockViolation("unexpected_argument", "body_size");
      }
      chunks.push(bytes);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, length);
  const isUpload = UPLOAD.test(new URL(request.url).pathname);
  if (isUpload !== type.startsWith("multipart/form-data")) {
    throw new MockViolation("unexpected_argument", "content-type");
  }
  if (!type.startsWith("multipart/form-data")) {
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Json;
    } catch {
      throw new MockViolation("unexpected_argument", "body");
    }
  }
  // A Worker upload: a `metadata` part in JSON, and one part for each module.
  // The input is the caller's own small upload, so the built-in parser is enough.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const form = await new Response(bytes, { headers: { "content-type": type } }).formData();
  const body: Record<string, Json> = {};
  const modules: Record<string, Json> = {};
  const seen = new Set<string>();
  for (const [name, part] of form) {
    if (seen.has(name)) throw new MockViolation("repeated_argument", "body");
    seen.add(name);
    const content = typeof part === "string" ? part : await part.text();
    if (name === "metadata" || name === "settings") body[name] = JSON.parse(content) as Json;
    else modules[name] = content;
  }
  return Object.keys(modules).length > 0 ? { ...body, modules } : body;
}
