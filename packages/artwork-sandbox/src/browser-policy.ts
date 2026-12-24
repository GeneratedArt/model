/**
 * Browser rules for artwork. Two reserved origins that can never resolve keep
 * the artwork, the page that embeds it and any real site apart.
 */
export const ARTWORK_ORIGIN = "https://artwork.invalid";
export const HOST_ORIGIN = "https://host.invalid";

/** `allow-same-origin` is absent, so the origin is opaque. */
export const IFRAME_SANDBOX = "allow-scripts";

export const DENIED_FEATURES = [
  "accelerometer",
  "autoplay",
  "bluetooth",
  "camera",
  "clipboard-read",
  "clipboard-write",
  "display-capture",
  "encrypted-media",
  "fullscreen",
  "geolocation",
  "gyroscope",
  "hid",
  "idle-detection",
  "local-fonts",
  "magnetometer",
  "microphone",
  "midi",
  "payment",
  "picture-in-picture",
  "publickey-credentials-get",
  "screen-wake-lock",
  "serial",
  "storage-access",
  "usb",
  "web-share",
  "xr-spatial-tracking",
] as const;

const DIRECTIVES: Record<string, string> = {
  "default-src": "'none'",
  "script-src": ARTWORK_ORIGIN,
  "style-src": `${ARTWORK_ORIGIN} 'unsafe-inline'`,
  "img-src": `${ARTWORK_ORIGIN} data:`,
  "font-src": ARTWORK_ORIGIN,
  "connect-src": "'none'",
  "media-src": "'none'",
  "object-src": "'none'",
  "worker-src": "'none'",
  "frame-src": "'none'",
  "manifest-src": "'none'",
  "base-uri": "'none'",
  "form-action": "'none'",
  "frame-ancestors": HOST_ORIGIN,
  // A capture opens the page directly, where no iframe attribute applies.
  sandbox: IFRAME_SANDBOX,
};

export const ARTWORK_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": Object.entries(DIRECTIVES)
    .map(([name, value]) => `${name} ${value}`)
    .join("; "),
  "permissions-policy": DENIED_FEATURES.map((f) => `${f}=()`).join(", "),
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
  "origin-agent-cluster": "?1",
  "cache-control": "no-store",
  // The sandboxed document has an opaque origin, so its own scripts count as
  // cross-origin. Access is limited by who can reach the server instead.
  "cross-origin-resource-policy": "cross-origin",
};

export const HOST_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `default-src 'none'; frame-src ${ARTWORK_ORIGIN}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "permissions-policy": DENIED_FEATURES.map((f) => `${f}=()`).join(", "),
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export const HOST_PAGE = `<!doctype html><meta charset="utf-8"><title>host</title>
<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>
<iframe sandbox="${IFRAME_SANDBOX}" allow="" referrerpolicy="no-referrer" src="${ARTWORK_ORIGIN}/index.html"></iframe>`;

/**
 * Response headers of the product renderer at GeneratedArt/website 363e142f,
 * with this package's reserved origin in place of the real gateway. They let a
 * fixture show how that embedding behaves.
 */
export const OBSERVED_PRODUCT_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": [
    `default-src 'self' ${ARTWORK_ORIGIN}`,
    `script-src 'self' 'unsafe-inline' ${ARTWORK_ORIGIN}`,
    `style-src 'self' 'unsafe-inline' ${ARTWORK_ORIGIN}`,
    `img-src 'self' data: blob: ${ARTWORK_ORIGIN}`,
    `connect-src 'self' ${ARTWORK_ORIGIN}`,
    "object-src 'none'",
    "base-uri 'none'",
  ].join("; "),
  "x-frame-options": "SAMEORIGIN",
  "referrer-policy": "no-referrer",
};

export interface EmbeddingObservation {
  sandbox: string | null;
  csp: string | null;
  artworkOrigin: string;
  hostOrigin: string;
}

const EXACT =
  /^(?:https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/[^\s*]*)?|'(?:nonce|sha(?:256|384|512))-[a-z0-9+/=_-]+')$/;

/** Names what an embedding is missing. An empty result means that it meets this policy. */
export function auditEmbedding(o: EmbeddingObservation): string[] {
  const problems: string[] = [];
  const tokens = new Set((o.sandbox ?? "").toLowerCase().split(/\s+/).filter(Boolean));
  if (o.sandbox === null) problems.push("iframe:no-sandbox");
  for (const t of tokens) if (t !== "allow-scripts") problems.push(`iframe:${t}`);
  if (new URL(o.artworkOrigin).origin === new URL(o.hostOrigin).origin)
    problems.push("origin:shared-with-host");

  const csp = new Map<string, string[]>();
  for (const part of (o.csp ?? "").split(";")) {
    const [name = "", ...values] = part.trim().toLowerCase().split(/\s+/);
    // A browser honours the first copy of a directive and ignores the rest.
    if (name && !csp.has(name)) csp.set(name, values);
  }
  const effective = (name: string) =>
    csp.get(name) ??
    (name === "worker-src" ? (csp.get("child-src") ?? csp.get("script-src")) : undefined) ??
    csp.get("default-src");
  const none = (name: string, values = effective(name)) =>
    values?.length === 1 && values[0] === "'none'";
  for (const name of ["connect-src", "worker-src", "object-src", "frame-src"])
    if (!none(name)) problems.push(`csp:${name}`);
  for (const name of ["base-uri", "form-action"])
    if (!none(name, csp.get(name))) problems.push(`csp:${name}`);
  if (!csp.has("default-src")) problems.push("csp:default-src");
  // Every other source list, known to this code or not, has to name its origins.
  for (const [name, values] of csp) {
    if (!/-src(?:-elem|-attr)?$/.test(name) || name === "script-src") continue;
    const isScript = name.startsWith("script-src");
    const allowed = (v: string) =>
      v === "'none'" ||
      v === "'self'" ||
      EXACT.test(v) ||
      (!isScript && ["data:", "blob:"].includes(v)) ||
      (name.startsWith("style-src") && v === "'unsafe-inline'");
    if (values.length === 0 || !values.every(allowed)) problems.push(`csp:${name}`);
  }
  const script = effective("script-src");
  // Named origins only. A scheme such as `https:` or a wildcard lets any site in.
  if (!script?.length || !script.every((v) => v === "'none'" || v === "'self'" || EXACT.test(v)))
    problems.push("csp:script-src");
  const ancestors = csp.get("frame-ancestors");
  if (
    ancestors?.length !== 1 ||
    ![new URL(o.hostOrigin).origin, "'none'"].includes(ancestors[0] ?? "")
  )
    problems.push("csp:frame-ancestors");
  const sandbox = csp.get("sandbox");
  if (!sandbox) problems.push("csp:sandbox-missing-for-direct-capture");
  else if (sandbox.some((t) => t !== "allow-scripts")) problems.push("csp:sandbox");
  return [...new Set(problems)];
}
