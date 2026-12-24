export type IpfsErrorCode =
  | "cid_invalid"
  | "cid_unsupported"
  | "block_missing"
  | "block_mismatch"
  | "block_malformed"
  | "node_unsupported"
  | "path_not_found"
  | "path_is_directory"
  | "path_is_file"
  | "path_unsafe"
  | "limit_exceeded"
  | "parameters_invalid"
  | "zip_malformed"
  | "zip_unsupported"
  | "zip_unsafe"
  | "recovery_refused";

/** `where` is a CID or a path inside the bundle, never file content. */
export class IpfsError extends Error {
  readonly code: IpfsErrorCode;
  readonly where: string;

  constructor(code: IpfsErrorCode, where = "") {
    super(where === "" ? code : `${code}: ${where}`);
    this.name = "IpfsError";
    this.code = code;
    this.where = where;
  }
}
