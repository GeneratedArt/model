import { crc32, inflateSync } from "node:zlib";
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

const MAX_SIDE = 8192;
/** Samples per pixel by colour type. Screenshots do not use a palette. */
const CHANNELS: Partial<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/**
 * Width and height of a complete PNG, or null. It checks every chunk and
 * unpacks the pixel data, because a header alone also survives a cut-off write.
 */
export function pngSize(data: Uint8Array): { width: number; height: number } | null {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 8 || b.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n") return null;
  let size: { width: number; height: number; bytes: number; row: number } | null = null;
  const packed: Buffer[] = [];
  let at = 8;
  let leftImageData = false;
  while (at + 12 <= b.length) {
    const length = b.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > b.length || crc32(b.subarray(at + 4, end - 4)) !== b.readUInt32BE(end - 4))
      return null;
    const type = b.toString("latin1", at + 4, at + 8);
    const body = b.subarray(at + 8, end - 4);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(type) || (type === "IHDR") !== (at === 8)) return null;
    if (type === "IHDR") {
      if (length !== 13) return null;
      const width = body.readUInt32BE(0);
      const height = body.readUInt32BE(4);
      const channels = CHANNELS[body.readUInt8(9)];
      const plain = body.readUInt8(8) === 8 && body.readUInt32BE(9) % 0x1000000 === 0;
      if (!channels || !plain || !(width > 0 && height > 0)) return null;
      if (width > MAX_SIDE || height > MAX_SIDE) return null;
      size = { width, height, bytes: height * (1 + width * channels), row: 1 + width * channels };
    } else if (type === "IDAT") {
      if (leftImageData) return null;
      packed.push(body);
    } else if (type === "IEND") {
      if (!size || length !== 0 || end !== b.length || packed.length === 0) return null;
      try {
        const compressed = Buffer.concat(packed);
        // Node returns the buffer and the zlib engine with info enabled.
        const { buffer: pixels, engine } = inflateSync(compressed, {
          maxOutputLength: size.bytes,
          info: true,
        }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        if (pixels.length !== size.bytes || engine.bytesWritten !== compressed.length) return null;
        // Each row starts with its filter, and only 0 to 4 exist.
        for (let i = 0; i < pixels.length; i += size.row) if ((pixels[i] ?? 5) > 4) return null;
        return { width: size.width, height: size.height };
      } catch {
        return null;
      }
    } else {
      if (/^[A-Z]/u.test(type)) return null;
      leftImageData ||= packed.length > 0;
    }
    at = end;
  }
  return null;
}

const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;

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
    const known = Object.hasOwn(FAILED, render.outcome) ? FAILED[render.outcome] : undefined;
    const [status, reason] = known ?? ["failed", "RENDERER_UNAVAILABLE"];
    return { status, reasons: [reason] };
  }
  if (render.pageStatus !== 200) return { status: "failed", reasons: ["PAGE_ERROR"] };

  const reasons: Reason[] = [];
  if (render.readiness !== "signal") reasons.push("READINESS_NOT_SIGNALLED");
  if (render.tokenHash !== job.tokenHash) reasons.push("TOKEN_HASH_MISMATCH");
  if (render.bundleDigest !== job.bundleDigest) reasons.push("BUNDLE_MISMATCH");
  if (!isBytes(render.image)) reasons.push("IMAGE_MISSING");
  else {
    const size = pngSize(render.image);
    if (size?.width !== job.width || size.height !== job.height) reasons.push("IMAGE_DIMENSIONS");
    if (!stored || !isBytes(stored.bytes)) reasons.push("OBJECT_MISSING");
    else {
      const metadata = Object(stored.metadata) as Partial<Record<string, string>>;
      if (sha256(stored.bytes) !== sha256(render.image)) reasons.push("OBJECT_MISMATCH");
      const expected = objectMetadata(job, render.image);
      if (Object.keys(expected).some((k) => metadata[k] !== expected[k]))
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
