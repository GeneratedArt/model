import { canonicalize, isTimestamp, type Sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  type Context,
  refKey,
  requireContext,
} from "../../core/contracts/index.ts";
import {
  accept,
  type Disposition,
  evaluate,
  type Finding,
  isAtLeast,
  profileDigest,
  resolve,
  saysTheSame,
  type SectionKind,
  type SecuritySnapshot,
  snapshotDigest,
} from "../engine/index.ts";
import { issueVerification } from "../engine/ledger.ts";
import { type Evidence, isIntact, type Proposal, requireSame } from "./propose.ts";

/** What is known about the change that was made. The planner's receipt says it. */
export interface MadeChange {
  readonly by: string;
  /** When it was finished. Evidence from before this proves nothing. */
  readonly at: string;
  /**
   * Whether it deleted something on purpose. Otherwise a thing that is no longer listed proves
   * nothing: a narrower grant or a dropped alias hides it in the same way.
   */
  readonly removed: boolean;
}

/** What tells several items about one resource apart. Without a name only their number counts. */
const NAMED_BY: Record<SectionKind, string | null> = {
  ...{ dns_records: null, zone_settings: "setting", waf_rules: null, access_apps: null },
  ...{ access_policies: null, api_operations: null, r2_buckets: null, r2_domains: "domain" },
  ...{ workers: null, worker_bindings: "name", dependencies: "package", advisories: "advisory" },
};

/** Whether something about this resource was listed before and is not any more. */
function isGone(
  { finding: { resource }, scopeAlias, retest }: Proposal,
  before: SecuritySnapshot,
  after: SecuritySnapshot,
): boolean {
  const listed = (snapshot: SecuritySnapshot) => {
    const counts = new Map<string, number>();
    const names = snapshot.sections
      .filter((s) => s.scopeAlias === scopeAlias && retest.sections.includes(s.kind))
      .flatMap(({ kind, items }) =>
        items
          .filter((item) => refKey(item.resource) === refKey(resource))
          .map(({ fields }) => {
            const name = (fields as Readonly<Record<string, unknown>>)[NAMED_BY[kind] ?? ""];
            return canonicalize([kind, name ?? null]);
          }),
      );
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
    return counts;
  };
  const now = listed(after);
  return [...listed(before)].some(([name, count]) => (now.get(name) ?? 0) < count);
}

export interface Retest {
  /**
   * - `fixed`: it is gone, everything was seen, and nothing else got worse.
   * - `still_there`: the same resource still breaks the rule, perhaps in another way.
   * - `regression`: it is gone, but something else is wrong now that was not wrong before.
   * - `unknown`: the new evidence does not show enough. That includes a resource that is not
   *   listed any more, unless the change removed it.
   */
  readonly outcome: "fixed" | "still_there" | "regression" | "unknown";
  /** Findings that are new or say something else since the baseline, open ones first. */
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
  if ([before, finding].some((x) => x.evidenceClass !== after.evidenceClass))
    throw stale("the evidence is of another kind");

  // The baseline is judged at its own time. Its age is no news.
  const old = evaluate(before, profile, rules, Date.parse(proposal.preparedAt));
  const report = evaluate(after, profile, rules, now);
  const known = new Map(old.findings.map((f) => [f.findingRef, f]));
  // Also a known problem with another value. It may be worse now, and nobody looked at that.
  const added = report.findings.filter((f) => {
    const was = known.get(f.findingRef);
    if (was === undefined) return true;
    return f.result === "fail" && f.findingRef !== finding.findingRef && !saysTheSame(was, f);
  });
  const { rule, resource } = proposal.finding;
  const same = report.findings.filter(
    (f) => f.rule.id === rule.id && JSON.stringify(f.resource) === JSON.stringify(resource),
  );
  const coverage = report.coverage.find(
    (c) => c.ruleId === rule.id && c.scopeAlias === proposal.scopeAlias,
  );
  // Every section behind the answer must have been read after the change, and after the problem
  // was last seen. It may have come back in between.
  const sections = new Set(proposal.retest.sections);
  const isFresh = after.sections
    .filter((s) => s.scopeAlias === proposal.scopeAlias && sections.has(s.kind))
    .every((s) => s.observedAt > change.at && s.observedAt > finding.lastSeenAt);

  const outcome = ((): Retest["outcome"] => {
    const isStill = same.some(
      (f) =>
        f.result === "fail" && (f.findingRef === finding.findingRef || !known.has(f.findingRef)),
    );
    if (isStill) return "still_there";
    if (!isFresh || coverage?.state !== "complete") return "unknown";
    if (same.some((f) => f.result === "unknown")) return "unknown";
    // A caller without types could leave it out, so only `true` counts.
    if ((change.removed as unknown) !== true && isGone(proposal, before, after)) return "unknown";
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
    ...{ decision: decision.decision, source: "person", reason, evidenceRef, expiresAt },
    ...{ by: context.principalId, decidedAt: new Date(now).toISOString() },
  });
}
