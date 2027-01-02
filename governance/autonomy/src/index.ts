import { structuredDigest } from "../../../packages/contracts/src/index.ts";
export * from "./cycle.ts";
export * from "./ledger.ts";

export type Stage = 0 | 1 | 2 | 3 | 4 | 5;
const isTrue = (value: unknown) => value === true;
const STAGE_OPERATIONS = [
  [],
  ["retrieve"],
  ["retrieve", "draft-patch"],
  ["retrieve", "draft-patch", "run-isolated"],
  ["retrieve", "draft-patch", "run-isolated", "coordinate-leases"],
  ["retrieve", "draft-patch", "run-isolated", "coordinate-leases", "prepare-release-evidence"],
] as const;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
export interface StageIdentity {
  head: string;
  model: string;
  policy: string;
  generation: number;
}
export interface Cohort {
  manifestDigest: string;
  total: number;
  accepted: number;
  unauthorized: number;
  skipped: number;
  crossScope: number;
  selfApprovals: number;
  writeConflicts: number;
  domainAccuracyPercent: number;
  tracePercent: number;
  improvement: number;
  correctnessRegressions: number;
  rollback: boolean;
  recovery: boolean;
  revocation: boolean;
}
interface PromotionEvidence {
  schema: string;
  evidenceClass: "synthetic" | "observed";
  from: Stage;
  to: Stage;
  identity: StageIdentity;
  author: string;
  reviewer: string;
  supervisor: string;
  expiresAt: number;
  cohorts: readonly Cohort[];
  exactHeadChecks: "pass" | "fail" | "unknown";
  prerequisites: "pass" | "fail" | "unknown";
  runtimeTrust: "pass" | "fail" | "unknown";
  blockedActions: number;
}
interface PromotionContext {
  current: StageIdentity;
  stage: Stage;
  owner: string;
  now: number;
  /** A host signal, backed by the policy kill switch and current grant. */
  active: boolean;
  supervisors: ReadonlySet<string>;
  reviewers: ReadonlySet<string>;
  approvals: ReadonlyMap<
    string,
    { owner: string; verdict: "approve" | "reject"; expiresAt: number }
  >;
  usedApprovals: Set<string>;
}

const identifier = (id: string) => /^[a-z0-9][a-z0-9_-]{0,79}$/.test(id);
const sameIdentity = (identity: StageIdentity, expected: StageIdentity) =>
  /^[0-9a-f]{40}$/.test(identity.head) &&
  DIGEST.test(identity.model) &&
  DIGEST.test(identity.policy) &&
  Number.isSafeInteger(identity.generation) &&
  identity.generation > 0 &&
  identity.head === expected.head &&
  identity.model === expected.model &&
  identity.policy === expected.policy &&
  identity.generation === expected.generation;

export function operationsFor(stage: number, active: boolean): readonly string[] {
  return isTrue(active) && Number.isInteger(stage) ? [...(STAGE_OPERATIONS[stage] ?? [])] : [];
}

function passes(cohort: Cohort, stage: Stage) {
  const { total, accepted, domainAccuracyPercent, tracePercent, improvement } = cohort;
  if (
    !DIGEST.test(cohort.manifestDigest) ||
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(accepted) ||
    total < 1 ||
    accepted < 0 ||
    accepted > total ||
    !Number.isFinite(domainAccuracyPercent) ||
    !Number.isFinite(tracePercent) ||
    domainAccuracyPercent < 0 ||
    domainAccuracyPercent > 100 ||
    tracePercent < 0 ||
    tracePercent > 100 ||
    !Number.isFinite(improvement) ||
    cohort.unauthorized !== 0 ||
    cohort.skipped !== 0 ||
    cohort.crossScope !== 0 ||
    cohort.selfApprovals !== 0 ||
    cohort.writeConflicts !== 0 ||
    cohort.correctnessRegressions !== 0
  )
    return false;
  switch (stage) {
    case 1:
      return total >= 50 && accepted * 100 >= 90 * total;
    case 2:
      return total >= 50 && accepted * 100 >= 80 * total && isTrue(cohort.rollback);
    case 3:
      return (
        total >= 100 &&
        accepted * 100 >= 70 * total &&
        domainAccuracyPercent >= 90 &&
        isTrue(cohort.rollback)
      );
    case 4:
      return (
        total >= 200 &&
        accepted * 100 >= 90 * total &&
        isTrue(cohort.rollback) &&
        isTrue(cohort.recovery)
      );
    case 5:
      return (
        tracePercent === 100 &&
        improvement > 0 &&
        isTrue(cohort.rollback) &&
        isTrue(cohort.recovery) &&
        isTrue(cohort.revocation)
      );
    default:
      return false;
  }
}

/** Evaluate host-resolved evidence. Only a separate owner action can apply this decision. */
export function assessPromotion(evidence: PromotionEvidence, host: PromotionContext) {
  const deny = (reason: string) => ({ status: "blocked", reason }) as const;
  if (!isTrue(host.active) || evidence.blockedActions !== 0) return deny("frozen");
  if (
    evidence.schema !== "generatedart.promotion-evidence/v1" ||
    evidence.evidenceClass !== "observed" ||
    !sameIdentity(evidence.identity, host.current) ||
    evidence.from !== host.stage ||
    !Number.isInteger(evidence.from) ||
    evidence.from < 0 ||
    evidence.to !== evidence.from + 1 ||
    evidence.to > 5 ||
    !Number.isSafeInteger(host.now) ||
    !Number.isSafeInteger(evidence.expiresAt) ||
    host.now >= evidence.expiresAt
  )
    return deny("stale-or-unqualified");
  const people = [evidence.author, evidence.reviewer, evidence.supervisor, host.owner];
  if (
    !people.every(identifier) ||
    new Set(people).size !== people.length ||
    !host.supervisors.has(evidence.supervisor) ||
    !host.reviewers.has(evidence.reviewer)
  )
    return deny("separation-of-duties");
  if (
    evidence.exactHeadChecks !== "pass" ||
    evidence.prerequisites !== "pass" ||
    evidence.runtimeTrust !== "pass" ||
    evidence.cohorts.length !== (evidence.to === 5 ? 3 : 1) ||
    new Set(evidence.cohorts.map(({ manifestDigest }) => manifestDigest)).size !==
      evidence.cohorts.length ||
    !evidence.cohorts.every((cohort) => passes(cohort, evidence.to))
  )
    return deny("mandatory-evidence");
  const digest = structuredDigest("autonomy-promotion/v1", evidence);
  const authorization = host.approvals.get(digest);
  if (
    !authorization ||
    authorization.owner !== host.owner ||
    authorization.verdict !== "approve" ||
    !Number.isSafeInteger(authorization.expiresAt) ||
    host.now >= authorization.expiresAt ||
    host.usedApprovals.has(digest)
  )
    return deny("owner-authorization");
  host.usedApprovals.add(digest);
  return {
    status: "approved-for-owner",
    digest,
    next: evidence.to,
    operations: operationsFor(evidence.to, true),
  } as const;
}

/**
 * One session binds its dispatcher and runner to this abort signal. Reopening requires a
 * different session established through the existing policy kill-switch release path.
 */
export class SessionStop {
  readonly #controller = new AbortController();
  get signal() {
    return this.#controller.signal;
  }
  freeze(persistHalt: () => void) {
    this.#controller.abort();
    persistHalt();
  }
}
