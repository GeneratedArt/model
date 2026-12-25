import { createHash } from "node:crypto";
import { SHA256 } from "@generatedart/security-policy";
import { Reject } from "./reject.ts";

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array>;
}
/**
 * Supplied by the caller. It must not follow redirects itself. This package
 * ships no network transport, so importing it cannot cause a live request.
 */
export type Transport = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<TransportResponse>;

export interface TransferOptions {
  /** Exact hostnames. The first request may go only to `apiHost`. */
  apiHost: string;
  downloadHosts: readonly string[];
  authorization?: string;
  maxBytes: number;
  maxRedirects?: number;
  timeoutMs: number;
  /** From provider metadata, never from the artifact. */
  trustedDigest: string | null | undefined;
}

function admitUrl(raw: string, base: string | undefined, hosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new Reject("URL_NOT_ALLOWED", "unparseable");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !hosts.includes(url.hostname)
  ) {
    throw new Reject("URL_NOT_ALLOWED");
  }
  return url;
}

export function parseTrustedDigest(value: string | null | undefined): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new Reject("TRUSTED_DIGEST_MISSING");
  return value;
}

export async function download(
  startUrl: string,
  transport: Transport,
  opts: TransferOptions,
): Promise<Buffer> {
  // Checked first: without it no byte could ever be accepted.
  const expected = parseTrustedDigest(opts.trustedDigest);
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      abort.abort();
      fail(new Reject("TRANSFER_TIMEOUT"));
    }, opts.timeoutMs);
  });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
    abort.abort();
  }

  async function run(): Promise<Buffer> {
    let url = admitUrl(startUrl, undefined, [opts.apiHost]);
    let credential = opts.authorization;
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = { accept: "application/octet-stream" };
      if (credential !== undefined) headers["authorization"] = credential;
      const res = await transport(url.href, { headers, signal: abort.signal });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        if (hop >= (opts.maxRedirects ?? 3)) throw new Reject("TOO_MANY_REDIRECTS");
        const next = admitUrl(res.headers["location"] ?? "", url.href, [
          opts.apiHost,
          ...opts.downloadHosts,
        ]);
        // Once dropped, the credential never comes back, even for a bounce home.
        if (next.origin !== url.origin) credential = undefined;
        url = next;
        continue;
      }
      if (res.status !== 200) throw new Reject("HTTP_STATUS", String(res.status));
      return await receive(res);
    }
  }

  async function receive(res: TransportResponse): Promise<Buffer> {
    const declared = res.headers["content-length"];
    if (declared !== undefined && !/^\d{1,15}$/.test(declared))
      throw new Reject("TRANSFER_TRUNCATED", "bad length");
    if (declared !== undefined && Number(declared) > opts.maxBytes)
      throw new Reject("TRANSFER_TOO_LARGE");
    const hash = createHash("sha256");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      if (abort.signal.aborted) throw new Reject("TRANSFER_TIMEOUT");
      size += chunk.byteLength;
      if (size > opts.maxBytes) throw new Reject("TRANSFER_TOO_LARGE");
      hash.update(chunk);
      chunks.push(chunk);
    }
    if (declared !== undefined && Number(declared) !== size) throw new Reject("TRANSFER_TRUNCATED");
    if (`sha256:${hash.digest("hex")}` !== expected) throw new Reject("DIGEST_MISMATCH");
    return Buffer.concat(chunks);
  }
}
