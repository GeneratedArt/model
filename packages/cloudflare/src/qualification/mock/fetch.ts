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
    if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || !(rest || s3)) {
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

/** Code goes up as a form. The provider takes neither JSON nor plain text there. */
const UPLOAD = /\/workers\/scripts\/[^/]+(?:\/versions)?$/u;
/** The settings of a Worker take a form too, and nothing else does. */
const SETTINGS_PATH = /\/workers\/scripts\/[^/]+\/settings(?:\?|$)/u;

async function readBody(request: Request): Promise<Json | undefined> {
  if (request.body === null) return undefined;
  const type = request.headers.get("content-type") ?? "";
  const isUpload = UPLOAD.test(new URL(request.url).pathname);
  if (isUpload !== type.startsWith("multipart/form-data") && !SETTINGS_PATH.test(request.url)) {
    throw new MockViolation("unexpected_argument", "content-type");
  }
  if (!type.startsWith("multipart/form-data")) {
    try {
      return JSON.parse(await request.text()) as Json;
    } catch {
      throw new MockViolation("unexpected_argument", "body");
    }
  }
  // A Worker upload: a `metadata` part in JSON, and one part for each module.
  // The input is the caller's own small upload, so the built-in parser is enough.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const form = await request.formData();
  const body: Record<string, Json> = {};
  const modules: Record<string, Json> = {};
  for (const [name, part] of form) {
    const content = typeof part === "string" ? part : await part.text();
    if (name === "metadata" || name === "settings") body[name] = JSON.parse(content) as Json;
    else modules[name] = content;
  }
  return Object.keys(modules).length > 0 ? { ...body, modules } : body;
}
