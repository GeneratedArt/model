import type { Sha256 } from "@generatedart/contracts";
import { ConnectorError, type Context, requireContext } from "../../core/contracts/index.ts";
import {
  accept,
  type Disposition,
  evaluate,
  type Finding,
  isAtLeast,
  profileDigest,
  resolve,
  type SecuritySnapshot,
  snapshotDigest,
} from "../engine/index.ts";
import { issueVerification } from "../engine/ledger.ts";
import { type Evidence, isIntact, type Proposal, requireSame } from "./propose.ts";
import { isTimestamp } from "@generatedart/contracts";

/** What is known about the change that was made. The planner's receipt says it. */
export interface MadeChange {
  readonly by: string;
  /** When it was finished. Evidence from before this proves nothing. */
  readonly at: string;
}

export interface Retest {
  /**
   * - `fixed`: it is gone, everything was seen, and nothing else got worse.
   * - `still_there`: the same resource still breaks the rule, perhaps in another way.
   * - `regression`: it is gone, but something else is wrong now that was not wrong before.
   * - `unknown`: the new evidence does not show enough.
   */
  readonly outcome: "fixed" | "still_there" | "regression" | "unknown";
  /** Findings that are new since the baseline, open ones first. */
  readonly added: readonly string[];
  readonly reportDigest: Sha256;
  readonly verifiedBy: string;
  /** Resolved for `fixed`. Unchanged for every other outcome. */
  readonly finding: Finding;
}

const stale = (reason: string) => new ConnectorError("stale_state", reason);

/**
 * Checks a fix with new evidence. The caller is the one who verifies, and must be neither the
 * author of the proposal nor the one who made the change. `before` is the proposal's baseline.
 */
export function verify(
  given: Context,
  finding: Finding,
  proposal: Proposal,
  change: MadeChange,
  before: SecuritySnapshot,
  { snapshot: after, profile, rules, now }: Evidence,
): Retest {
  const context = requireContext(given);
  for (const part of [finding, proposal, before, after]) requireSame(context, part);
  const { principalId: verifiedBy } = context;
  if (verifiedBy === proposal.preparedBy || verifiedBy === change.by) {
    throw new ConnectorError("policy_denied", "somebody else has to verify it");
  }
  if (!isIntact(proposal) || proposal.finding.findingRef !== finding.findingRef) {
    throw new ConnectorError("plan_mismatch", "the proposal is about another finding");
  }
  if (snapshotDigest(before) !== proposal.baseline.snapshotDigest) {
    throw stale("this is not the baseline of the proposal");
  }
  // Another rule or another requirement could call the same state fine.
  if (rules.version !== proposal.ruleSetVersion) throw stale("the rules changed");
  if (profileDigest(profile) !== proposal.profileDigest) throw stale("the profile changed");
  if (!isTimestamp(change.at) || change.at < proposal.baseline.observedAt) {
    throw stale("the change is older than the baseline");
  }
  if (Date.parse(change.at) > now) throw stale("the change is not finished");
  if (after.evidenceClass !== before.evidenceClass) throw stale("the evidence is of another kind");

  // The baseline is judged at its own time. Its age is no news.
  const old = evaluate(before, profile, rules, Date.parse(proposal.preparedAt));
  const report = evaluate(after, profile, rules, now);
  const known = new Map(old.findings.map((f) => [f.findingRef, f.result]));
  const added = report.findings.filter(
    (f) =>
      !known.has(f.findingRef) || (known.get(f.findingRef) === "unknown" && f.result === "fail"),
  );
  const { rule, resource } = proposal.finding;
  const same = report.findings.filter(
    (f) => f.rule.id === rule.id && JSON.stringify(f.resource) === JSON.stringify(resource),
  );
  const coverage = report.coverage.find(
    (c) => c.ruleId === rule.id && c.scopeAlias === proposal.scopeAlias,
  );
  // Every section behind the answer must have been read after the change.
  const sections = new Set(proposal.retest.sections);
  const isFresh = after.sections
    .filter((s) => s.scopeAlias === proposal.scopeAlias && sections.has(s.kind))
    .every((s) => s.observedAt > change.at);

  const outcome = ((): Retest["outcome"] => {
    const isStill = same.some(
      (f) =>
        f.result === "fail" && (f.findingRef === finding.findingRef || !known.has(f.findingRef)),
    );
    if (isStill) return "still_there";
    if (!isFresh || coverage?.state !== "complete") return "unknown";
    if (same.some((f) => f.result === "unknown")) return "unknown";
    if (added.some((f) => f.result === "fail")) return "regression";
    return added.length > 0 ? "unknown" : "fixed";
  })();
  const verifiedAt = report.evaluatedAt;
  const { findingRef, projectKey } = finding;
  return {
    outcome,
    added: [...added]
      .sort((a, b) => (a.result === b.result ? 0 : a.result === "fail" ? -1 : 1))
      .map((f) => f.findingRef),
    ...{ reportDigest: report.digest, verifiedBy },
    finding:
      outcome === "fixed"
        ? resolve(
            finding,
            issueVerification({
              ...{ findingRef, projectKey, verifiedBy, verifiedAt, reportDigest: report.digest },
            }),
          )
        : finding,
  };
}

/** Which people may decide, from the host's own directory. A model is not in it. */
export type People = (projectKey: string, principalId: string) => "owner" | "reviewer" | null;

export const MAX_DISPOSITION_MS = 90 * 24 * 60 * 60 * 1000;

/** Records that a person leaves an open finding as it is, for a limited time. */
export function dispose(
  given: Context,
  finding: Finding,
  decision: Pick<Disposition, "decision" | "reason" | "evidenceRef" | "expiresAt">,
  people: People,
  now: number,
): Finding {
  const context = requireContext(given);
  requireSame(context, finding);
  const role = people(context.projectKey, context.principalId);
  if (role === null) throw new ConnectorError("policy_denied", "only a person decides this");
  // The rule's own severity counts, or a milder one in the profile would lower the bar.
  const isSerious = isAtLeast(finding.ruleSeverity, "high") || isAtLeast(finding.severity, "high");
  if (isSerious && role !== "owner") {
    throw new ConnectorError("policy_denied", "only the owner decides this");
  }
  const { reason, evidenceRef, expiresAt } = decision;
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(reason)) {
    throw new ConnectorError("invalid_request", "/reason: not a code");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/.test(evidenceRef)) {
    throw new ConnectorError("invalid_request", "/evidenceRef: not a reference");
  }
  const life = isTimestamp(expiresAt) ? Date.parse(expiresAt) - now : NaN;
  if (!(life > 0 && life <= MAX_DISPOSITION_MS)) {
    throw new ConnectorError("invalid_request", "/expiresAt: bad lifetime");
  }
  return accept(finding, {
    ...{ decision: decision.decision, reason, evidenceRef, expiresAt },
    ...{ by: context.principalId, decidedAt: new Date(now).toISOString() },
  });
}
