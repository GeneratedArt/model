import type { Classification, Role, Sha256 } from "@generatedart/contracts";

/** One thing somebody wants to do, as facts. It holds no content and no free text. */
export interface ActionQuery {
  readonly action:
    /** Asked for a new lease, and with its epoch at each renewal and at submission. */
    | "task.lease"
    /** A writer's scope when it takes a lease, and each changed file when it submits. */
    | "repo.write"
    | "repo.review"
    | "repo.promote"
    | "gate.decide"
    | "branch.adopt";
  /** `task:<id>`, `path:<path>`, `gate:<name>` or `branch:<revision>`. Asked one at a time. */
  readonly resource: string;
  readonly principal: { readonly id: string; readonly role: Role };
  readonly project: string;
  readonly classification: Classification;
  /** Null when the action does not belong to a task. */
  readonly task: { readonly id: string; readonly purpose: string } | null;
  /** The policy that the task or decision was written under. */
  readonly policyVersion: string;
  /** Null outside a lease. */
  readonly leaseEpoch: number | null;
  /** What a decision is on, or the patch being submitted. Null when there is neither. */
  readonly target: Sha256 | null;
}

export interface ActionDecision {
  readonly allow: boolean;
  /** A short code. Anything else is not repeated in an error. */
  readonly reason: string;
}

/**
 * Decides whether an action may happen, in addition to the rules here. It can only refuse
 * more. An error, or an answer that is not exactly an approval, is a refusal.
 */
export type Authorize = (query: ActionQuery) => ActionDecision;

export const denyAll: Authorize = () => ({ allow: false, reason: "no_policy_configured" });

/** Why the query is refused, or null when it is allowed. */
export function refusalFor(authorize: Authorize, query: ActionQuery): string | null {
  // Callers outside type checking may return anything, a promise included.
  let answer: unknown;
  try {
    answer = authorize(query);
  } catch {
    return "policy_error";
  }
  const { allow, reason } = Object(answer) as { allow?: unknown; reason?: unknown };
  if (allow === true) return null;
  return typeof reason === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : "denied";
}
