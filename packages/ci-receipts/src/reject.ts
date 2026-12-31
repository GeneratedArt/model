/** Closed list, so a reason can be stored without carrying artifact text. */
export type RejectReason =
  | "URL_NOT_ALLOWED"
  | "TOO_MANY_REDIRECTS"
  | "HTTP_STATUS"
  | "TRANSFER_TOO_LARGE"
  | "TRANSFER_TRUNCATED"
  | "TRANSFER_TIMEOUT"
  | "TRUSTED_DIGEST_MISSING"
  | "DIGEST_MISMATCH"
  | "ARCHIVE_MALFORMED"
  | "ARCHIVE_UNSUPPORTED"
  | "ARCHIVE_LIMIT"
  | "ARCHIVE_PATH"
  | "ARCHIVE_DUPLICATE"
  | "ARCHIVE_CRC"
  | "BAD_UTF8"
  | "BAD_JSON"
  | "DUPLICATE_KEY"
  | "SCHEMA"
  | "MANIFEST_MISSING"
  | "MEMBER_MISMATCH"
  | "ATTRIBUTION_MISMATCH"
  | "ATTEMPT_STALE"
  | "RUN_NOT_COMPLETE"
  | "ARTIFACT_EXPIRED"
  | "ATTEMPT_UNPROVEN"
  | "PRODUCER_BINDING_MISSING"
  | "PRODUCER_BINDING_MISMATCH"
  | "PATCH_MISMATCH"
  | "ORACLE_MISMATCH"
  | "PARSE"
  | "DUPLICATE_ASSERTION"
  | "CONFLICT"
  | "CONTENT_DIFFERS"
  | "REDACTION_FAILED"
  | "CHECKPOINT_CONFLICT";

export class Reject extends Error {
  readonly reason: RejectReason;
  constructor(reason: RejectReason, detail = "") {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
  }
}
