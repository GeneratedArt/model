import {
  ConnectorError,
  type ErrorCode,
  fail,
  type Outcome,
  outcomeSchema,
  type Provenance,
  type Schema,
} from "../../core/contracts/index.ts";

/**
 * What a tool answers with. MCP clients want an object at the root, so that is said there too.
 * The variants inside are what closes it.
 */
export const envelopeOf = (data: Schema): Schema => ({
  type: "object",
  additionalProperties: true,
  ...outcomeSchema(data),
});

/** Each rule that can stop a call here, and the shared error code it is reported under. */
export const RULES = {
  unknown_tool: "invalid_request",
  invalid_input: "invalid_request",
  no_context: "policy_denied",
  not_granted: "policy_denied",
  grant_expired: "policy_denied",
  wrong_environment: "policy_denied",
  policy_denied: "policy_denied",
  stale_registry: "stale_state",
  withdrawn: "operation_disabled",
  operation_missing: "operation_disabled",
  operation_disabled: "operation_disabled",
  no_adapter: "operation_disabled",
  adapter_failed: "internal_error",
  malformed_output: "malformed_response",
  output_blocked: "malformed_response",
  output_too_large: "response_too_large",
  deadline_exceeded: "deadline_exceeded",
  cancelled: "cancelled",
  shutting_down: "cancelled",
  too_many_calls: "rate_limited",
  audit_unavailable: "audit_unavailable",
  outcome_unknown: "mutation_uncertain",
} as const satisfies Record<string, ErrorCode>;
export type Rule = keyof typeof RULES;

export const refuse = (rule: Rule, provenance: Provenance): Outcome<never> =>
  fail(new ConnectorError(RULES[rule], rule), provenance);
