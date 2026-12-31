import { type Sha256, structuredDigest } from "@generatedart/contracts";
import type { Risk } from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import { descriptorDigest, parseScope, type Scope, TRIAL_STEPS } from "./scope.ts";

/** Each ends the run. What is left is then skipped, and so missing. */
export const STOP_RULES = [
  "cancelled",
  "outside_window",
  "approval_withdrawn",
  "revision_changed",
  "request_cap",
  "cost_cap",
  "cost_unknown",
  "token_not_active",
  "wrong_account",
  "grant_changed",
  "permission_missing",
  "permission_too_wide",
  "operation_changed",
  "evidence_changed",
  "evidence_not_independent",
  "unexpected_request",
  "mixed_networks",
  "step_uncertain",
  "cleanup_failed",
  "restoration_unverified",
  "restoration_changed",
  "output_failed",
] as const;
export type StopRule = (typeof STOP_RULES)[number];

export interface CertificationPlan {
  readonly schemaVersion: 1;
  readonly scope: Scope;
  readonly revision: string;
  readonly manifestDigest: Sha256;
  readonly preparedBy: string;
  readonly operations: readonly {
    readonly id: string;
    readonly risk: Risk;
    readonly method: string | null;
    readonly path: string | null;
    readonly permissionCandidates: readonly string[];
    readonly entitlement: string | null;
    readonly sourceRevision: string | null;
  }[];
  /** One for the token, one or more for each sample. A list can need more, up to the cap. */
  readonly leastRequests: number;
  readonly expectedEvidence: readonly string[];
  readonly stopRules: readonly StopRule[];
  /** Separate decisions of the owner. One does not include another. */
  readonly approvalsNeeded: readonly string[];
  readonly digest: Sha256;
}

/**
 * A dry run. It sends nothing and allows nothing. An owner decides on its digest, which changes
 * with the commit, the operations and every line of the scope.
 */
export function planCertification(
  input: unknown,
  facts: { readonly revision: string; readonly preparedBy: string },
): CertificationPlan {
  const scope = parseScope(input);
  const ids = scope.operations.map(({ id }) => id);
  const base = {
    schemaVersion: 1,
    scope,
    revision: facts.revision,
    manifestDigest: MANIFEST.digest,
    preparedBy: facts.preparedBy,
    operations: ids.map((id) => {
      const { risk, method, path, permissionCandidates, entitlement, sourceRevision } =
        MANIFEST.get(id).descriptor;
      return { id, risk, method, path, permissionCandidates, entitlement, sourceRevision };
    }),
    leastRequests: 1 + scope.samples.length + (scope.trials?.count ?? 0) * TRIAL_STEPS.length,
    expectedEvidence:
      scope.mode === "real_read"
        ? ["token status, account and permissions", "one verdict for each sample"]
        : ["one receipt for each step of each trial", "what is left at the end: nothing"],
    stopRules: STOP_RULES,
    approvalsNeeded: scope.mode === "real_read" ? ["real_read"] : TRIAL_STEPS,
  } as const;
  return { ...base, digest: structuredDigest("cloudflare/certification-plan/v1", base) };
}

/** What has to be settled before an owner is asked. An empty list allows nothing either. */
export function planProblems(plan: CertificationPlan): readonly string[] {
  const { scope } = plan;
  const problems: string[] = [];
  if (scope.requestCap < plan.leastRequests) problems.push("request_cap_too_low");
  for (const { id, descriptorDigest: pinned } of scope.operations) {
    const { descriptor } = MANIFEST.get(id);
    if (descriptorDigest(id) !== pinned) problems.push(`operation_changed:${id}`);
    const { permissionCandidates } = descriptor;
    // Which of them is enough is for the provider to say. None is a guess we do not make.
    if (!permissionCandidates.some((one) => scope.grant.permissions.includes(one)))
      problems.push(`permission_missing:${id}`);
  }
  return problems;
}
