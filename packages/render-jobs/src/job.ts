import {
  closed,
  digestOf,
  int,
  nullable,
  oneOf,
  SHA256,
  str,
  type Check,
} from "@generatedart/security-policy";

/** Proposed job message. It names exact inputs, so two equal jobs are one job. */
export interface RenderJob {
  schema: "generatedart.render-job/v1";
  kind: "preview" | "mint";
  project: string;
  bundleCid: string;
  /** Digest of the admitted bundle. The CID alone is not checked by a gateway client. */
  bundleDigest: string;
  tokenHash: string;
  width: number;
  height: number;
  edition: {
    chainId: number;
    contract: string;
    tokenId: number;
    /** Output key that this job may replace. Null when the edition has no image yet. */
    replaces: string | null;
  } | null;
}

/** CIDv0, or CIDv1 in base32. Checks the form only, not the content. */
export const CID = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{58})$/;
export const TOKEN_HASH = /^0x[0-9a-f]{64}$/;

const shape: Check = closed({
  schema: oneOf("generatedart.render-job/v1"),
  kind: oneOf("preview", "mint"),
  project: str(/^[a-z0-9][a-z0-9-]{0,63}$/),
  bundleCid: str(CID),
  bundleDigest: str(SHA256),
  tokenHash: str(TOKEN_HASH),
  width: int(64, 4096),
  height: int(64, 4096),
  edition: nullable(
    closed({
      chainId: int(1),
      contract: str(/^0x[0-9a-f]{40}$/),
      tokenId: int(0),
      replaces: nullable(str(/^captures\/v1\/[0-9a-f]{64}\.png$/)),
    }),
  ),
});

export type JobProblem =
  | "NOT_AN_OBJECT"
  | "SCHEMA_UNVERSIONED"
  | "CID_MISSING"
  | "CID_INVALID"
  | "BUNDLE_DIGEST_MISSING"
  | "TOKEN_HASH_MISSING"
  | "TOKEN_HASH_INVALID"
  | "DIMENSIONS_MISSING"
  | "EDITION_MISMATCH"
  | "SHAPE";

/** Names every reason that a message cannot lead to a verified capture. */
export function diagnose(message: unknown): JobProblem[] {
  if (typeof message !== "object" || message === null || Array.isArray(message))
    return ["NOT_AN_OBJECT"];
  const m = message as Record<string, unknown>;
  const out: JobProblem[] = [];
  if (m["schema"] !== "generatedart.render-job/v1") out.push("SCHEMA_UNVERSIONED");
  const cid = m["bundleCid"] ?? m["cid"];
  if (cid === undefined || cid === null || cid === "") out.push("CID_MISSING");
  else if (typeof cid !== "string" || !CID.test(cid)) out.push("CID_INVALID");
  if (typeof m["bundleDigest"] !== "string") out.push("BUNDLE_DIGEST_MISSING");
  const hash = m["tokenHash"] ?? m["token_hash"] ?? m["hash"];
  if (hash === undefined || hash === null) out.push("TOKEN_HASH_MISSING");
  else if (typeof hash !== "string" || !TOKEN_HASH.test(hash)) out.push("TOKEN_HASH_INVALID");
  if (m["width"] === undefined || m["height"] === undefined) out.push("DIMENSIONS_MISSING");
  if (out.length > 0) return out;
  if (shape(message, "job")) return ["SHAPE"];
  const job = message as RenderJob;
  return (job.kind === "mint") === (job.edition !== null) ? [] : ["EDITION_MISMATCH"];
}

export const jobId = (job: RenderJob): string => digestOf(job);

/** Derived from the inputs. A producer cannot point a job at another object. */
export const outputKey = (job: RenderJob): string =>
  `captures/v1/${jobId(job).slice("sha256:".length)}.png`;

export const editionId = (e: NonNullable<RenderJob["edition"]>): string =>
  `${e.chainId}:${e.contract}:${e.tokenId}`;
