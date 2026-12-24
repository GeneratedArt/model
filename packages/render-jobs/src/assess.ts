import { sha256 } from "@generatedart/security-policy";
import { diagnose, jobId, outputKey, type RenderJob } from "./job.ts";

export interface RenderEvidence {
  outcome:
    | "rendered"
    | "timed-out"
    | "cancelled"
    | "browser-ended"
    | "page-error"
    | "embedding-blocked"
    | "unavailable";
  pageStatus: number | null;
  /** `fallback` means that a timer ran out, not that the artwork was ready. */
  readiness: "signal" | "fallback" | null;
  /** What the page says it used, and what the asset server says it served. */
  tokenHash: string | null;
  bundleDigest: string | null;
  image: Uint8Array | null;
}

/** Read back from the store after the write. */
export interface StoredObject {
  bytes: Uint8Array;
  metadata: Readonly<Record<string, string>>;
}

export type CaptureStatus =
  "verified" | "unverified" | "timed-out" | "cancelled" | "failed" | "missing";

export type Reason =
  | "INVALID_JOB"
  | "NO_RENDER_EVIDENCE"
  | "TIMED_OUT"
  | "CANCELLED"
  | "BROWSER_ENDED"
  | "PAGE_ERROR"
  | "EMBEDDING_BLOCKED"
  | "RENDERER_UNAVAILABLE"
  | "READINESS_NOT_SIGNALLED"
  | "TOKEN_HASH_MISMATCH"
  | "BUNDLE_MISMATCH"
  | "IMAGE_MISSING"
  | "IMAGE_DIMENSIONS"
  | "OBJECT_MISSING"
  | "OBJECT_MISMATCH"
  | "OBJECT_METADATA"
  | "INDEX_MISSING"
  | "INDEX_MISMATCH";

export interface Assessment {
  status: CaptureStatus;
  reasons: Reason[];
}

export interface CaptureEvidence {
  job: unknown;
  render: RenderEvidence | null;
  stored: StoredObject | null;
  /** The edition's image pointer, read back. Only mint jobs have one. */
  indexed: string | null;
}

const FAILED: Partial<Record<RenderEvidence["outcome"], [CaptureStatus, Reason]>> = {
  "timed-out": ["timed-out", "TIMED_OUT"],
  cancelled: ["cancelled", "CANCELLED"],
  "browser-ended": ["failed", "BROWSER_ENDED"],
  "page-error": ["failed", "PAGE_ERROR"],
  "embedding-blocked": ["failed", "EMBEDDING_BLOCKED"],
  unavailable: ["failed", "RENDERER_UNAVAILABLE"],
};

/** Width and height from a PNG header, or null. */
export function pngSize(data: Uint8Array): { width: number; height: number } | null {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 24 || b.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n") return null;
  if (b.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** The object metadata that binds an image to its inputs. */
export const objectMetadata = (job: RenderJob, image: Uint8Array): Record<string, string> => ({
  "job-id": jobId(job),
  "bundle-digest": job.bundleDigest,
  "token-hash": job.tokenHash,
  "image-digest": sha256(image),
});

/**
 * The only place that can call a capture verified. There is no field for the
 * queue acknowledgement, because it is not evidence about the image.
 */
export function assessCapture(e: CaptureEvidence): Assessment {
  if (diagnose(e.job).length > 0) return { status: "failed", reasons: ["INVALID_JOB"] };
  const job = e.job as RenderJob;
  const { render, stored } = e;
  if (!render) return { status: "missing", reasons: ["NO_RENDER_EVIDENCE"] };
  if (render.outcome !== "rendered") {
    const [status, reason] = FAILED[render.outcome] ?? ["failed", "RENDERER_UNAVAILABLE"];
    return { status, reasons: [reason] };
  }
  if (render.pageStatus !== 200) return { status: "failed", reasons: ["PAGE_ERROR"] };

  const reasons: Reason[] = [];
  if (render.readiness !== "signal") reasons.push("READINESS_NOT_SIGNALLED");
  if (render.tokenHash !== job.tokenHash) reasons.push("TOKEN_HASH_MISMATCH");
  if (render.bundleDigest !== job.bundleDigest) reasons.push("BUNDLE_MISMATCH");
  if (!render.image) reasons.push("IMAGE_MISSING");
  else {
    const size = pngSize(render.image);
    if (size?.width !== job.width || size.height !== job.height) reasons.push("IMAGE_DIMENSIONS");
    if (!stored) reasons.push("OBJECT_MISSING");
    else {
      if (sha256(stored.bytes) !== sha256(render.image)) reasons.push("OBJECT_MISMATCH");
      const expected = objectMetadata(job, render.image);
      if (Object.keys(expected).some((k) => stored.metadata[k] !== expected[k]))
        reasons.push("OBJECT_METADATA");
    }
  }
  if (job.kind === "mint") {
    if (e.indexed === null) reasons.push("INDEX_MISSING");
    else if (e.indexed !== outputKey(job)) reasons.push("INDEX_MISMATCH");
  }
  if (reasons.length === 0) return { status: "verified", reasons };
  // A timer that ran out is a timeout, even when a screenshot exists.
  return { status: render.readiness === "fallback" ? "timed-out" : "unverified", reasons };
}
