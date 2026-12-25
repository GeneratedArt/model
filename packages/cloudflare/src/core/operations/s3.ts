import type { ManifestEntry } from "./manifest.ts";

/** Commit of `cloudflare/cloudflare-docs` that the entries below were reviewed against. */
const DOCS_REVISION = "e9e3246cee8f73e249af1599d5ad4ddf43ace8b5";

const base = {
  version: 1,
  transport: "s3",
  scope: "account",
  targetKind: "r2_bucket",
  risk: "READ",
  // Object names can say what a private object is.
  dataClass: "content",
  permissionCandidates: ["Workers R2 Storage Bucket Item Read"],
  entitlement: null,
  sourceRevision: DOCS_REVISION,
  disabledReason: null,
} as const;

const rest = { itemsAt: "", body: null, document: null } as const;
const text = { type: "string", minLength: 1, maxLength: 1024 } as const;

/** Object names and metadata. There is no operation that reads an object. */
export const S3_OPERATIONS: readonly ManifestEntry[] = [
  {
    descriptor: {
      ...{ ...base, id: "r2.objects.list", method: "GET", path: "/{bucket_name}" },
      pagination: { mode: "token", maxPageSize: 1000 },
    },
    // A prefix is required, so that nobody lists a whole bucket by leaving it out.
    query: {
      type: "object",
      additionalProperties: false,
      required: ["prefix"],
      properties: { prefix: text },
    },
    paging: {
      parameter: "continuation-token",
      sizeParameter: "max-keys",
      minPageSize: 1,
      nextAt: null,
    },
    ...rest,
  },
  {
    descriptor: {
      ...{ ...base, id: "r2.objects.head", method: "HEAD", path: "/{bucket_name}/{object_key}" },
      pagination: { mode: "single", maxPageSize: null },
    },
    // The one parameter that belongs in the path. No alias can stand for an object.
    query: {
      type: "object",
      additionalProperties: false,
      required: ["object_key"],
      properties: { object_key: text },
    },
    paging: null,
    ...rest,
  },
];
