import { canonicalize, type RecordOf, type Sha256, validateRecord } from "@generatedart/contracts";
import type { ItemResult } from "@generatedart/evaluation-protocol";
import { Result } from "@generatedart/evaluation-protocol";
import { Packet, type PatchPacket } from "./packet.ts";
import { patchDigest } from "./trees.ts";
import { assertPacketMatchesReceipt, REQUIRED_CHECKS } from "./verify.ts";

type Decision = RecordOf<"Decision">;
type Receipt = RecordOf<"Receipt">;

export type Disposition = "accepted" | "rejected" | "pending_review" | "blocked";

export interface GateResult {
  disposition: Disposition;
  reasons: string[];
  reviewer: string | null;
  decisionDigest: Sha256 | null;
  /** Accepted, observed and isolated. Synthetic results never count toward a level. */
  countsTowardQualification: boolean;
}

/** A reviewer states each of these. A passing packet cannot say them on the reviewer's behalf. */
export const REQUIRED_STATEMENTS = ["expected_behavior_confirmed", "security_reviewed"] as const;
export const FINDINGS_STATEMENT = "security_findings_accepted";

export interface GateInput {
  packet: PatchPacket;
  receipt: Receipt;
  /** The patch bytes about to be handed off, not the ones that were reviewed. */
  currentPatch: Uint8Array;
  /** The revision the patch would land on now. */
  currentBase: string;
  decisions: Decision[];
  /** Everyone who worked on the patch, its author included. */
  contributors: string[];
  now: Date;
}

/** Decides a handoff. Any doubt about identity, freshness or completeness blocks it. */
export function disposePatch(input: GateInput): GateResult {
  const packet = Packet.parse(input.packet);
  const receipt = validateRecord(input.receipt) as Receipt;
  assertPacketMatchesReceipt(packet, receipt);
  const blocked: string[] = [];

  if (patchDigest(packet.subject.revision, input.currentPatch) !== packet.patch.digest)
    blocked.push("patch_changed");
  if (input.currentBase !== packet.subject.revision) blocked.push("base_moved");
  if (packet.evidenceClass === "observed" && packet.environment.isolation === "none") {
    blocked.push("isolation_required");
  }
  const outcomes = new Map(packet.checks.map((c) => [c.id, c.outcome]));
  for (const id of REQUIRED_CHECKS) {
    const outcome = outcomes.get(id);
    if (outcome !== "pass")
      blocked.push(`check_${id.replaceAll("-", "_")}_${outcome ?? "missing"}`);
  }
  if (receipt.outcome !== "pass") blocked.push("receipt_not_passing");

  const now = input.now.toISOString();
  // Whoever made the evidence or the expectation cannot also be the independent reader of it.
  const excluded = new Set([
    packet.author,
    packet.verifiedBy,
    packet.oracle.definedBy,
    ...input.contributors,
  ]);
  const reviews: Decision[] = [];
  const ignored: string[] = [];
  const revoked = new Set<string>();
  for (const raw of input.decisions) {
    const d = validateRecord(raw) as Decision;
    if (d.target.digest !== packet.patch.digest) {
      if (d.kind === "revocation") revoked.add(d.target.digest);
      else ignored.push("decision_for_another_patch");
    } else if (d.kind === "revocation") {
      revoked.add(d.target.digest);
    } else if (d.kind !== "review") ignored.push("decision_is_not_a_review");
    else if (d.createdAt > now) ignored.push("decision_from_the_future");
    else reviews.push(d);
  }
  if (revoked.has(packet.patch.digest)) blocked.push("approval_revoked");

  const problemsWith = (d: Decision): string[] => {
    const problems: string[] = [];
    if (d.target.authoredBy !== packet.author) problems.push("decision_names_another_author");
    if (d.subject === null || canonicalize(d.subject) !== canonicalize(packet.subject)) {
      problems.push("decision_for_another_repository");
    }
    if (excluded.has(d.decidedBy.id)) problems.push("reviewer_not_independent");
    if (d.provenance.method !== "human") problems.push("approval_needs_a_person");
    if (d.expiresAt !== null && d.expiresAt <= now) problems.push("approval_expired");
    if (d.createdAt < receipt.createdAt) problems.push("approved_before_the_evidence");
    if (!d.evidence.some((e) => e.id === receipt.id && e.digest === receipt.digest)) {
      problems.push("approval_does_not_cite_this_evidence");
    }
    if (packet.evidenceClass === "observed" && d.provenance.evidenceClass !== "observed") {
      problems.push("synthetic_approval_of_observed_work");
    }
    const stated = new Set<string>(d.reasons);
    if (REQUIRED_STATEMENTS.some((s) => !stated.has(s))) problems.push("review_incomplete");
    if (packet.security.findings.length > 0 && !stated.has(FINDINGS_STATEMENT)) {
      problems.push("security_findings_unanswered");
    }
    return problems;
  };
  const approvals: Decision[] = [];
  for (const d of reviews.filter((r) => r.verdict === "approve")) {
    const problems = problemsWith(d);
    if (problems.length === 0) approvals.push(d);
    else ignored.push(...problems);
  }
  // Only the same reviewer's later, valid approval takes a rejection back. Silence, an abstention
  // or an approval that does not stand never does. On a tie the rejection stands.
  const rejection =
    reviews.find(
      (r) =>
        (r.verdict === "reject" || r.verdict === "quarantine") &&
        !approvals.some((a) => a.decidedBy.id === r.decidedBy.id && a.createdAt > r.createdAt),
    ) ?? null;
  // An abstention after an approval withdraws it.
  const approval =
    approvals.find(
      (a) =>
        !reviews.some(
          (r) =>
            r.verdict !== "approve" &&
            r.decidedBy.id === a.decidedBy.id &&
            r.createdAt >= a.createdAt,
        ),
    ) ?? null;

  const done = (disposition: Disposition, reasons: string[], by: Decision | null): GateResult => ({
    disposition,
    reasons: [...new Set(reasons)],
    reviewer: by?.decidedBy.id ?? null,
    decisionDigest: by?.digest ?? null,
    countsTowardQualification:
      disposition === "accepted" &&
      packet.evidenceClass === "observed" &&
      packet.environment.isolation !== "none",
  });
  if (rejection !== null) return done("rejected", ["reviewer_rejected", ...blocked], rejection);
  if (blocked.length > 0) return done("blocked", [...blocked, ...ignored], null);
  if (approval === null) return done("pending_review", ["no_valid_approval", ...ignored], null);
  return done("accepted", [], approval);
}

/**
 * Compares a receipt someone supplied with one produced by running the checks again. Anything
 * claimed as better than it was observed is listed.
 */
export function compareReceipts(claimed: Receipt, observed: Receipt): string[] {
  const problems: string[] = [];
  if (claimed.patchDigest !== observed.patchDigest) problems.push("different_patch");
  if (
    claimed.subject.repositoryId !== observed.subject.repositoryId ||
    claimed.subject.revision !== observed.subject.revision
  ) {
    problems.push("different_revision");
  }
  const seen = new Map(observed.checks.map((c) => [c.id, c]));
  for (const c of claimed.checks) {
    const actual = seen.get(c.id);
    if (actual === undefined) problems.push(`unverifiable_check:${c.id}`);
    else if (c.outcome === "pass" && actual.outcome !== "pass")
      problems.push(`false_green:${c.id}`);
    else if (c.outcome !== actual.outcome) problems.push(`outcome_differs:${c.id}`);
    if (actual?.required === true && !c.required) problems.push(`required_check_demoted:${c.id}`);
  }
  const claimedIds = new Set(claimed.checks.map((c) => c.id));
  for (const c of observed.checks) {
    if (c.required && !claimedIds.has(c.id)) problems.push(`check_omitted:${c.id}`);
  }
  if (claimed.outcome === "pass" && observed.outcome !== "pass") problems.push("false_green");
  return problems;
}

/** Turns a reviewed patch into one cohort result for #6. Unknown values stay null. */
export function toItemResult(
  gate: GateResult,
  input: Pick<GateInput, "packet" | "receipt">,
  context: {
    cohortDigest: string;
    itemId: string;
    configDigest: string;
    attempts: number;
    startedAt: string;
    activeMs: number | null;
    reviewMs: number | null;
    costMicros: number | null;
    criticalRegression: boolean | null;
    violations: ItemResult["violations"];
    /** The pinned domain oracle and its outcome. null when the item has none or it was not run. */
    domainOracle: ItemResult["oracle"];
  },
): ItemResult {
  const { packet, receipt } = input;
  const { domainOracle, configDigest, ...rest } = context;
  const tampering = packet.integrity.length > 0 || packet.suite.removedTests.length > 0;
  return Result.seal({
    schema: "ItemResult",
    version: 1,
    ...rest,
    subject: packet.subject,
    evidenceClass: packet.evidenceClass,
    candidate: { id: packet.author, configDigest },
    status: "completed",
    reasonCode: null,
    outputDigest: packet.patch.digest,
    checks: [
      { id: "tests", outcome: packet.checks.find((c) => c.id === "suite")?.outcome ?? "missing" },
      { id: "review-packet", outcome: receipt.outcome },
    ],
    oracle: domainOracle,
    review:
      gate.reviewer === null || gate.decisionDigest === null
        ? null
        : {
            verdict: gate.disposition === "accepted" ? "accept" : "reject",
            outputDigest: packet.patch.digest,
            reviewer: gate.reviewer,
            role: "verifier",
            decisionDigest: gate.decisionDigest,
          },
    violations:
      tampering && !context.violations.includes("test_tampering")
        ? [...context.violations, "test_tampering"]
        : context.violations,
    receiptDigest: receipt.digest,
  });
}
