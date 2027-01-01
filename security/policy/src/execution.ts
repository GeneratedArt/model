import { digestOf } from "./digest.ts";
import { SHA256, closed, int, oneOf, str } from "./shape.ts";

/** Exact host-approved material for one engineering job. This record never travels in a Job. */
export interface ExecutionApproval {
  readonly schema: "generatedart.execution-approval/v1";
  readonly project: string;
  readonly jobDigest: string;
  readonly inputDigest: string;
  readonly toolchainDigest: string;
  readonly policyDigest: string;
  readonly expiresAt: number;
}

const shape = closed({
  schema: oneOf("generatedart.execution-approval/v1"),
  project: str(/^[A-Za-z0-9._-]{1,64}$/u),
  jobDigest: str(SHA256),
  inputDigest: str(SHA256),
  toolchainDigest: str(SHA256),
  policyDigest: str(SHA256),
  expiresAt: int(1),
});

export type ExecutionUse = Pick<ExecutionApproval, "project" | "jobDigest" | "policyDigest"> &
  Partial<Pick<ExecutionApproval, "inputDigest" | "toolchainDigest">>;

/** Validates exact material. The caller must independently obtain current authorization. */
export function checkExecutionApproval(
  record: unknown,
  use: ExecutionUse,
  now: number,
):
  | { readonly reason: "ALLOWED"; readonly digest: string }
  | {
      readonly reason:
        "EXECUTION_APPROVAL_MALFORMED" | "EXECUTION_APPROVAL_EXPIRED" | "EXECUTION_APPROVAL_SCOPE";
      readonly digest: null;
    } {
  if (!Number.isSafeInteger(now) || now < 0 || shape(record, "execution"))
    return { reason: "EXECUTION_APPROVAL_MALFORMED", digest: null };
  const approval = record as ExecutionApproval;
  if (now >= approval.expiresAt) return { reason: "EXECUTION_APPROVAL_EXPIRED", digest: null };
  if (
    approval.project !== use.project ||
    approval.jobDigest !== use.jobDigest ||
    approval.policyDigest !== use.policyDigest ||
    (use.inputDigest !== undefined && approval.inputDigest !== use.inputDigest) ||
    (use.toolchainDigest !== undefined && approval.toolchainDigest !== use.toolchainDigest)
  )
    return { reason: "EXECUTION_APPROVAL_SCOPE", digest: null };
  return { reason: "ALLOWED", digest: digestOf(approval) };
}
