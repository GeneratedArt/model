import type { PlanStatus } from "../../change/planner/index.ts";
import type { Fault } from "../mock/index.ts";
import type { RecoveryBench } from "./bench.ts";
import type { CrashPoint } from "./bench.ts";
import type { Drill } from "./kinds.ts";

/**
 * How far a run gets when something goes wrong at step `k` of `n`.
 * - `none`: step `k` did not happen, and nothing after it.
 * - `rest`: step `k` happened in spite of the trouble, and the run went on to the end.
 * - `only`: step `k` happened, but the run stopped there because it could not know that in time.
 */
export type Reach = "none" | "rest" | "only";

export interface Trouble {
  readonly id: string;
  readonly fault?: Fault;
  readonly crash?: CrashPoint;
  /** Something that happens just before the step, after the one before it was confirmed. */
  readonly before?:
    "approval_revoked" | "policy_changed" | "grant_changed" | "audit_down" | "foreign";
  /** Milliseconds until a read shows a change. Only used for the first step. */
  readonly invisibleFor?: number;
  readonly reach: Reach;
  /** How many requests the step may cause. Never more than one. */
  readonly requests: 0 | 1;
  /** Whether the first answer must admit that the outcome is not known. */
  readonly doubt: boolean;
}

/**
 * Written by hand from what the provider does under each fault, not from the executor. The rule
 * behind it: a change that reached the provider is found again, one that did not is never
 * claimed, and nothing is sent a second time to find out.
 */
export const TROUBLES: readonly Trouble[] = [
  { id: "nothing goes wrong", reach: "rest", requests: 1, doubt: false },
  // The provider says no.
  ...(
    [
      { kind: "unauthenticated" },
      { kind: "forbidden" },
      { kind: "not_found" },
      { kind: "conflict" },
      { kind: "rate_limited", retryAfter: 5 },
    ] as const satisfies readonly Fault[]
  ).map((fault): Trouble => {
    return { id: `refused: ${fault.kind}`, fault, reach: "none", requests: 1, doubt: false };
  }),
  // It happened, and the answer is lost or damaged.
  ...(
    [
      { kind: "commit_then_timeout" },
      { kind: "commit_then_reset" },
      { kind: "commit_then_error", status: 500 },
      { kind: "commit_then_error", status: 504 },
      { kind: "truncated_body" },
      { kind: "empty_body" },
      { kind: "wrong_shape" },
      { kind: "success_false" },
    ] as const satisfies readonly Fault[]
  ).map((fault): Trouble => {
    const status = "status" in fault ? ` ${String(fault.status)}` : "";
    return { id: `lost: ${fault.kind}${status}`, fault, reach: "rest", requests: 1, doubt: false };
  }),
  // It did not happen, and nobody says so.
  ...(
    [
      { kind: "connection_reset" },
      { kind: "server_error", status: 503 },
      { kind: "html_error", status: 502 },
      { kind: "redirect", location: "https://example.test/" },
      { kind: "stalled" },
    ] as const satisfies readonly Fault[]
  ).map((fault): Trouble => {
    return { id: `never arrived: ${fault.kind}`, fault, reach: "none", requests: 1, doubt: true };
  }),
  // The ground moved before the step.
  ...(
    ["approval_revoked", "policy_changed", "grant_changed", "audit_down", "foreign"] as const
  ).map((before): Trouble => {
    return { id: `beforehand: ${before}`, before, reach: "none", requests: 0, doubt: false };
  }),
  // The process died and another one took over.
  {
    id: "crash before the intent",
    crash: "before_intent",
    reach: "rest",
    requests: 1,
    doubt: false,
  },
  { id: "crash before signing", crash: "before_sign", reach: "none", requests: 0, doubt: true },
  { id: "crash before sending", crash: "after_intent", reach: "none", requests: 0, doubt: true },
  { id: "crash after the change", crash: "after_commit", reach: "rest", requests: 1, doubt: false },
  // The change shows late.
  { id: "visible after 5 s", invisibleFor: 5000, reach: "rest", requests: 1, doubt: false },
  { id: "visible after 90 s", invisibleFor: 90_000, reach: "only", requests: 1, doubt: true },
  { id: "visible after 7 min", invisibleFor: 420_000, reach: "only", requests: 1, doubt: true },
  {
    id: "lost answer and visible after 7 min",
    fault: { kind: "commit_then_timeout" },
    invisibleFor: 420_000,
    reach: "only",
    requests: 1,
    doubt: true,
  },
];

export interface Expected {
  /** Steps that must be in place, counted from the first. */
  readonly inPlace: number;
  readonly status: PlanStatus;
  readonly requests: number;
}

/** The end of a run, after every doubt was cleared up. */
export function expectedEnd(
  { steps }: Drill,
  k: number,
  { reach, requests, doubt }: Trouble,
): Expected {
  const inPlace = reach === "none" ? k : reach === "only" ? k + 1 : steps.length;
  const isAll = inPlace === steps.length;
  const matters = steps.slice(0, inPlace).some(({ inert }) => inert !== true);
  return {
    inPlace,
    status:
      reach === "none" && doubt
        ? "unknown"
        : isAll
          ? "succeeded"
          : matters
            ? "recovery_required"
            : "failed",
    requests: reach === "rest" ? steps.length : k + requests,
  };
}

export function arrange(
  bench: RecoveryBench,
  approvalRef: string,
  trouble: Trouble,
  k: number,
  foreign: () => unknown,
): void {
  if (trouble.before === undefined) return;
  bench.onStep = (n) => {
    if (n !== k) return;
    if (trouble.before === "approval_revoked") bench.approvals.revoked.add(approvalRef);
    if (trouble.before === "policy_changed") bench.approvals.policyRevision = "policy-2";
    if (trouble.before === "grant_changed") {
      // The gate knows the grants that are in force, so it answers with the new one.
      bench.directory.revision = "grant-2";
      bench.approvals.grantRevision = "grant-2";
    }
    if (trouble.before === "audit_down") bench.audit.broken = true;
    if (trouble.before === "foreign") foreign();
  };
}
