export type OutcomeStatus = "ok" | "partial" | "denied" | "unavailable" | "failed" | "unknown";

/**
 * Every error code and the one status it leads to, so that two lanes cannot report the same
 * event differently.
 */
export const ERROR_STATUS = {
  // Refused here, before any request to the provider.
  invalid_request: "failed",
  policy_denied: "denied",
  approval_invalid: "denied",
  plan_mismatch: "denied",
  stale_state: "denied",
  cursor_invalid: "denied",
  operation_disabled: "unavailable",
  credential_unavailable: "unavailable",
  audit_unavailable: "unavailable",
  // Reported by the provider.
  unauthorized: "denied",
  forbidden: "denied",
  not_entitled: "unavailable",
  not_found: "failed",
  conflict: "failed",
  rate_limited: "unavailable",
  provider_rejected: "failed",
  provider_unavailable: "unavailable",
  // Seen by the transport.
  network_failure: "unavailable",
  deadline_exceeded: "unavailable",
  cancelled: "failed",
  redirect_refused: "failed",
  malformed_response: "failed",
  response_too_large: "failed",
  internal_error: "failed",
  /** A plan stopped halfway. What it changed is known and still in place. */
  recovery_required: "failed",
  /** Data arrived, but not all of it. */
  incomplete: "partial",
  /** A change may or may not have happened. Read the provider before doing anything else. */
  mutation_uncertain: "unknown",
} as const satisfies Record<string, Exclude<OutcomeStatus, "ok">>;

export type ErrorCode = keyof typeof ERROR_STATUS;
export const ERROR_CODES = Object.keys(ERROR_STATUS) as ErrorCode[];

/**
 * An expected failure. `reason` names a rule or a location. It never holds a provider message,
 * an ID, a URL or any other input.
 */
export class ConnectorError extends Error {
  override readonly name = "ConnectorError";
  readonly code: ErrorCode;
  readonly reason: string;
  /** How long the provider asked to wait. Null when it did not say. */
  readonly retryAfterMs: number | null;

  constructor(code: ErrorCode, reason: string, retryAfterMs: number | null = null) {
    super(`${code}: ${reason}`);
    this.code = code;
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
  }
}
