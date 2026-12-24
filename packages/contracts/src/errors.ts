export type ContractErrorCode =
  | "invalid_utf8"
  | "invalid_json"
  | "not_canonical"
  | "not_serializable"
  | "too_large"
  | "unknown_schema"
  | "unsupported_version"
  | "schema_violation"
  | "semantic_violation"
  | "digest_mismatch"
  | "duplicate_record"
  | "unresolved_reference"
  | "stale_reference"
  | "content_mismatch"
  | "project_mismatch"
  | "classification_violation";

/**
 * Every contract failure is one of these. `path` is a JSON pointer into the record.
 * Messages name rules and locations. They never echo record values, which may be private.
 */
export class ContractError extends Error {
  override readonly name = "ContractError";
  readonly code: ContractErrorCode;
  readonly path: string;

  constructor(code: ContractErrorCode, message: string, path = "") {
    super(`${code}${path === "" ? "" : ` at ${path}`}: ${message}`);
    this.code = code;
    this.path = path;
  }
}
