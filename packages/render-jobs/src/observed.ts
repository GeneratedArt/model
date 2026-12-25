/**
 * What the product code does at one pinned revision, restated from its source.
 * Nothing here contacts the product. If the revision moves, every statement in
 * this file has to be read again.
 */
export const OBSERVED = {
  repository: "GeneratedArt/website",
  revision: "363e142fb9f636478761e80d94e6dfe752e98159",
  blobs: {
    capture: {
      path: "workers/capture/src/index.ts",
      blob: "5ea4d533e4890f7a5a0005b496a26788c1db3c6a",
    },
    captureConfig: {
      path: "workers/capture/wrangler.toml",
      blob: "a7594dfe51a87406af894f2b0e8ff034e882cb70",
    },
    renderer: {
      path: "workers/renderer/src/index.ts",
      blob: "b41cebbe6cd5af9200fb9c07ff1924a8a55c20d5",
    },
    previewProducer: {
      path: "workers/api/src/routes/projects.ts",
      blob: "1e5b19fbef2eca1cceeaabd2b31e1e1fe4f7b763",
    },
    mintPage: {
      path: "app/src/pages/mint/[slug].astro",
      blob: "04c71f0e424f065378a704efc115065e9ca9962d",
    },
    templateSdk: {
      path: "templates/art-template/src/ga-sdk.js",
      blob: "890c6fca2b2ac0232ba9e08ca7ac446ace864ae6",
    },
  },
  maxRetries: 3,
  retryDelaySeconds: 30,
  readinessFallbackMs: 25_000,
  navigationTimeoutMs: 30_000,
  viewport: { width: 2048, height: 2048 },
} as const;

/** The message that `POST /projects/:slug/preview` puts on the queue. */
export function observedPreviewMessage(input: {
  projectId: string;
  slug: string;
  repo: string;
  tag: string | null;
  tokenHash: string;
  userId: string;
}) {
  return {
    type: "preview",
    project_id: input.projectId,
    slug: input.slug,
    repo: input.repo,
    tag: input.tag,
    token_hash: input.tokenHash,
    r2_key: `previews/${input.slug}/${input.tokenHash}.png`,
    requested_by: input.userId,
  };
}

/** The iframe address on the mint page. A missing CID becomes the text "null". */
export function observedMintPageUrl(rendererBase: string, bundleCid: string | null): string {
  return `${rendererBase}/render?cid=${String(bundleCid)}&hash=0xpreview`;
}

/** The address that the capture worker opens. It throws without a CID. */
export function observedCaptureUrl(
  rendererBase: string,
  job: { cid?: string; hash?: string; token_hash?: string; type: string },
): string {
  const hash = job.type === "mint" ? job.hash : job.token_hash;
  if (!job.cid) throw new Error("no cid for job");
  const { width, height } = OBSERVED.viewport;
  return `${rendererBase}/render?cid=${encodeURIComponent(job.cid)}&hash=${encodeURIComponent(String(hash))}&res=${width}x${height}`;
}

/** The renderer's parameter checks, in its order. */
export function observedRendererStatus(url: string): { status: 200 | 400 | 404; body: string } {
  const u = new URL(url);
  if (u.pathname !== "/render") return { status: 404, body: "not found" };
  const cid = u.searchParams.get("cid");
  const hash = u.searchParams.get("hash");
  if (!cid || !hash) return { status: 400, body: "missing cid/hash" };
  if (!/^[A-Za-z0-9]{10,120}$/.test(cid)) return { status: 400, body: "invalid cid" };
  if (!/^0x[0-9a-fA-F]{2,66}$/.test(hash)) return { status: 400, body: "invalid hash" };
  return { status: 200, body: "html" };
}

/** Where a relative address in the bundle ends up. The page has no base element. */
export function observedAssetUrl(rendererBase: string, cid: string, relative: string): string {
  return new URL(relative, `${rendererBase}/render?cid=${cid}&hash=0x00`).href;
}

export interface ObservedWorld {
  /** Status of the page the browser lands on. `goto` does not throw for 400 or 502. */
  pageStatus: number;
  /** False when navigation times out or the browser ends. */
  navigates: boolean;
  /** Whether a `ga:preview` message arrives before the 25 second fallback. */
  signals: boolean;
  storage: "ok" | "throws";
  /** Rows changed by the edition update, or an error. */
  index: number | "throws";
}

export interface ObservedDelivery {
  settled: "ack" | "retry";
  stored: boolean;
  /** What a reader would have needed to know and the worker does not record. */
  unrecorded: string[];
}

/** One delivery through the capture worker's queue handler. */
export function observedDelivery(
  job: { type: string; cid?: string; hash?: string; token_hash?: string },
  world: ObservedWorld,
): ObservedDelivery {
  const unrecorded: string[] = [];
  let stored = false;
  try {
    observedCaptureUrl("https://renderer.invalid", job);
    if (!world.navigates) throw new Error("navigation");
    if (world.pageStatus !== 200) unrecorded.push("PAGE_STATUS");
    if (!world.signals) unrecorded.push("READINESS_FALLBACK");
    if (world.storage === "throws") throw new Error("storage");
    stored = true;
    if (job.type === "mint") {
      if (world.index === "throws") throw new Error("index");
      if (world.index !== 1) unrecorded.push("INDEX_ROWS");
    }
    return { settled: "ack", stored, unrecorded };
  } catch {
    return { settled: "retry", stored, unrecorded };
  }
}
