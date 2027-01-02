export type OrchestratorErrorCode =
  | "invalid_task"
  | "cycle"
  | "unknown_dependency"
  | "repository_not_writable"
  | "unknown_principal"
  | "role_mismatch"
  | "profile_mismatch"
  | "not_ready"
  | "scope_conflict"
  | "lease_not_live"
  | "stale_base"
  | "out_of_scope"
  | "unsafe_change"
  | "empty_change"
  | "reviewer_conflict"
  | "wrong_target"
  | "not_approved"
  | "stale_patch"
  | "integrating"
  | "policy_denied"
  | "branch_moved"
  | "unsupported_state"
  | "already_open"
  | "verification_failed"
  | "git_failed";

/** Messages name rules, task IDs and paths inside the repository. Never file content. */
export class OrchestratorError extends Error {
  override readonly name = "OrchestratorError";
  readonly code: OrchestratorErrorCode;
  constructor(code: OrchestratorErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.code = code;
  }
}
