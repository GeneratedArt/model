import { type Sha256, structuredDigest } from "@generatedart/contracts";
import type { ChangeIntent } from "../../change/planner/index.ts";
import {
  ConnectorError,
  type Context,
  requireContext,
  type ResourceRef,
  type Risk,
} from "../../core/contracts/index.ts";
import {
  evaluate,
  type Finding,
  isAtLeast,
  type Observed,
  profileDigest,
  type RuleSet,
  saysTheSame,
  type SecuritySnapshot,
  snapshotDigest,
} from "../engine/index.ts";
import type { SecurityProfile } from "../rules/index.ts";
import { recipeFor } from "./recipes.ts";

/** What a person reads before deciding. It changes nothing, and it resolves nothing. */
export interface Proposal {
  readonly schema: "remediation-proposal/1";
  readonly projectKey: string;
  readonly environment: Context["environment"];
  readonly evidenceClass: "synthetic" | "observed";
  readonly preparedBy: string;
  readonly preparedAt: string;
  readonly finding: Pick<Observed, "findingRef" | "rule" | "resource" | "condition" | "severity">;
  readonly scopeAlias: string;
  readonly ruleSetVersion: Sha256;
  readonly profileDigest: Sha256;
  /** The state it was written for. */
  readonly baseline: { readonly snapshotDigest: Sha256; readonly observedAt: string };
  readonly target: ResourceRef;
  readonly actual: Observed["actual"];
  /** The same condition in other items. All of them have to go. */
  readonly others: Observed["others"];
  readonly expected: Observed["expected"];
  /** `none` means that this package knows no fix. */
  readonly by: "change" | "repository" | "person" | "none";
  /**
   * For the planner (#83), once somebody adds the baseline that the planner itself reads. Null
   * when the fix is not a change there, or when no lane offers that kind of change yet.
   */
  readonly intent: Omit<ChangeIntent, "baselineRef"> | null;
  /** The change that would be needed, if no lane offers it. */
  readonly unsupportedChange: string | null;
  readonly summary: string;
  readonly risk: Risk;
  readonly affects: readonly string[];
  readonly steps: readonly string[];
  readonly alternatives: readonly string[];
  readonly rollback: string;
  readonly retest: Observed["retest"];
  readonly digest: Sha256;
}

export interface Evidence {
  readonly snapshot: SecuritySnapshot;
  readonly profile: SecurityProfile;
  readonly rules: RuleSet<SecurityProfile>;
  readonly now: number;
}

const digestOf = (content: Omit<Proposal, "digest">): Sha256 =>
  structuredDigest("cloudflare-remediation-proposal/v1", content);

export function isIntact({ digest, ...content }: Proposal): boolean {
  return digestOf(content) === digest;
}

export function requireSame(
  context: Context,
  { projectKey, environment }: { projectKey: string; environment: string },
): void {
  if (projectKey !== context.projectKey || environment !== context.environment) {
    throw new ConnectorError("policy_denied", "it belongs to another project or environment");
  }
}

/**
 * Writes a proposal for an open finding. `changeKinds` are the ones that the host's planner
 * offers. The finding must still be there in the evidence, with the same values.
 */
export function propose(
  given: Context,
  finding: Finding,
  { snapshot, profile, rules, now }: Evidence,
  changeKinds: ReadonlySet<string>,
): Proposal {
  const context = requireContext(given);
  requireSame(context, finding);
  requireSame(context, snapshot);
  if (finding.evidenceClass !== snapshot.evidenceClass) {
    throw new ConnectorError("stale_state", "the evidence is of another kind");
  }
  if (finding.status !== "open") {
    throw new ConnectorError("conflict", "only an open finding needs a fix");
  }
  const report = evaluate(snapshot, profile, rules, now);
  const observed = report.findings.find((f) => f.findingRef === finding.findingRef);
  if (observed?.result !== "fail" || !saysTheSame(observed, { ...finding, result: "fail" })) {
    throw new ConnectorError("stale_state", "the evidence no longer shows this finding");
  }
  const recipe = recipeFor(observed, profile);
  const wanted = recipe?.change ?? null;
  const isOffered = wanted !== null && changeKinds.has(wanted.changeKind);
  const { findingRef, rule, resource, condition, severity } = observed;
  const content: Omit<Proposal, "digest"> = {
    ...{ schema: "remediation-proposal/1", projectKey: context.projectKey },
    ...{ environment: context.environment, evidenceClass: snapshot.evidenceClass },
    ...{ preparedBy: context.principalId, preparedAt: new Date(now).toISOString() },
    finding: { findingRef, rule, resource, condition, severity },
    scopeAlias: observed.scopeAlias,
    ...{ ruleSetVersion: rules.version, profileDigest: profileDigest(profile) },
    baseline: {
      snapshotDigest: snapshotDigest(snapshot),
      observedAt:
        observed.evidence
          .map((e) => e.observedAt)
          .sort()
          .at(-1) ?? report.evaluatedAt,
    },
    ...{ target: resource, actual: observed.actual, others: observed.others },
    expected: observed.expected,
    by: recipe?.by ?? "none",
    intent: isOffered ? { ...wanted, target: resource, findingRef } : null,
    unsupportedChange: isOffered ? null : (wanted?.changeKind ?? null),
    summary: recipe?.summary ?? "No fix is known here. A person has to work one out.",
    // Security settings are never ordinary development work.
    risk: "HIGH",
    affects: recipe?.affects ?? ["unknown"],
    steps: recipe?.steps ?? [],
    alternatives: recipe?.alternatives ?? [],
    rollback: recipe?.rollback ?? "unknown",
    retest: observed.retest,
  };
  return { ...content, digest: digestOf(content) };
}

export interface DraftIssue {
  readonly title: string;
  readonly body: string;
  /** Where it may go. The text describes a weakness that is still there. */
  readonly audience: "private";
}

/** Text for a person to use. Nothing in this package can post it. */
export function draftIssue(finding: Finding, proposal: Proposal): DraftIssue {
  if (proposal.finding.findingRef !== finding.findingRef || !isIntact(proposal)) {
    throw new ConnectorError("conflict", "the proposal is about another finding");
  }
  const { rule, resource, severity, why, evidence } = finding;
  const code = (value: unknown) => `\`${JSON.stringify(value).replaceAll("`", "'")}\``;
  const items = (lines: readonly string[], none: string) =>
    lines.length === 0 ? none : lines.map((line) => `- ${line}`).join("\n");
  const steps = proposal.steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
  const retest = `Read ${proposal.retest.sections.map(code).join(", ")} again. Expected: ${code(proposal.expected)}`;
  const body = [
    `DRAFT. Private: this weakness is ${finding.status}. Evidence: ${finding.evidenceClass}.`,
    `**${why}**`,
    `Resource: ${code(resource)}\nFound: ${[proposal.actual, ...proposal.others].map(code).join(", ")}\nExpected: ${code(proposal.expected)}`,
    `## Fix\n\n${proposal.summary}\n\n${steps || "No steps are known."}`,
    `## Affected\n\n${items(proposal.affects, "Unknown.")}`,
    `## Alternatives\n\n${items(proposal.alternatives, "None known.")}`,
    `## Rollback\n\n${proposal.rollback}`,
    `## Retest\n\n${retest}\n\nSomebody other than the person who made the change checks it.`,
    `## Evidence\n\n${items(
      evidence.map((e) => `${e.section}, ${e.observedAt}, ${code(e.receipt)}`),
      "None.",
    )}\n\nFinding ${code(finding.findingRef)}, rule ${code(rule.id)} version ${rule.version}`,
  ].join("\n\n");
  const urgent = isAtLeast(severity, "high") ? "[urgent] " : "";
  return { title: `${urgent}${rule.id}: ${resource.alias}`, body, audience: "private" };
}
