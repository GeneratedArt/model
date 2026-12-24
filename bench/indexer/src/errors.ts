export type IndexErrorCode =
  | "chain_unsupported"
  | "chain_mismatch"
  | "address_placeholder"
  | "address_invalid"
  | "range_invalid"
  | "range_gap"
  | "range_unlinked"
  | "ancestor_unknown"
  | "log_malformed"
  | "log_outside_range"
  | "log_conflict"
  | "log_set_changed"
  | "history_inconsistent"
  | "finality_violation"
  | "checkpoint_corrupt";

/** `where` names a block, transaction or token. */
export class IndexError extends Error {
  readonly code: IndexErrorCode;
  readonly where: string;

  constructor(code: IndexErrorCode, where = "") {
    super(where === "" ? code : `${code}: ${where}`);
    this.name = "IndexError";
    this.code = code;
    this.where = where;
  }
}
