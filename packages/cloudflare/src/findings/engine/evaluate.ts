import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import { ConnectorError, refKey, type ResourceRef } from "../../core/contracts/index.ts";
import {
  type CheckResult,
  type Evidence,
  findingRefOf,
  type Observed,
  type ProfileBase,
  type Report,
  type Rule,
  type RuleCoverage,
  type RuleSet,
  SEVERITIES,
} from "./model.ts";
import {
  type Item,
  itemsKey,
  type Section,
  type SectionKind,
  type SecuritySnapshot,
  snapshotDigest,
} from "./snapshot.ts";

export const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const profileDigest = (profile: ProfileBase): Sha256 =>
  structuredDigest("cloudflare-security-profile/v1", profile);

/** The one usable reading of a kind, or why there is none. */
function pick(
  snapshot: SecuritySnapshot,
  kind: SectionKind,
  scopeAlias: string,
  now: number,
): Section | string {
  const found = snapshot.sections.filter((s) => s.kind === kind && s.scopeAlias === scopeAlias);
  const [first] = found;
  if (first === undefined) return "not_read";
  const readable = found.filter((s) => s.state === "complete" || s.state === "partial");
  if (readable.length !== found.length) {
    return found.length > 1 ? "conflicting" : first.state;
  }
  // Two readings that disagree: nobody can tell which one is right.
  if (new Set(found.map((s) => `${s.state} ${itemsKey(s)}`)).size > 1) return "conflicting";
  const oldest = found.reduce((a, b) => (a.observedAt <= b.observedAt ? a : b));
  const age = now - Date.parse(oldest.observedAt);
  if (age < 0) return "from_the_future";
  return age > MAX_AGE_MS ? "stale" : oldest;
}

/**
 * Applies every rule to a snapshot. It reads nothing and changes nothing, and the same input
 * gives the same answer. Something that was not seen is unknown and never fine.
 */
export function evaluate<Profile extends ProfileBase>(
  snapshot: SecuritySnapshot,
  profile: Profile,
  { rules, version }: RuleSet<Profile>,
  now: number,
): Report {
  const { projectKey, environment, evidenceClass } = snapshot;
  if (profile.projectKey !== projectKey || profile.environment !== environment) {
    throw new ConnectorError("policy_denied", "the profile belongs elsewhere");
  }
  const findings = new Map<string, Observed>();
  const coverage: RuleCoverage[] = [];
  const times: string[] = [];

  for (const rule of rules) {
    const scopes = [...new Set(rule.scopes(profile))].sort();
    const others = new Set([
      ...rule.known(profile),
      ...snapshot.sections.filter((s) => rule.sections.includes(s.kind)).map((s) => s.scopeAlias),
    ]);
    for (const alias of scopes) others.delete(alias);
    // Nobody said what should be there, so nothing was checked.
    const unasked = scopes.length + others.size === 0 ? [null] : [...others].sort();
    for (const scopeAlias of unasked) {
      const missing = ["the profile has no requirement"];
      const none = { state: "none", missing, observedFrom: null } as const;
      coverage.push({ ruleId: rule.id, scopeAlias, ...none });
    }
    for (const scopeAlias of scopes) {
      const missing: string[] = [];
      const sections: Section[] = [];
      for (const kind of rule.sections) {
        const picked = pick(snapshot, kind, scopeAlias, now);
        if (typeof picked === "string") missing.push(`${kind}: ${picked}`);
        else {
          sections.push(picked);
          times.push(picked.observedAt);
          if (picked.state === "partial") missing.push(`${kind}: partial`);
        }
      }
      const isReadable = sections.length === rule.sections.length;
      const state = !isReadable ? "none" : missing.length > 0 ? "partial" : "complete";
      const [observedFrom = null] = sections.map((s) => s.observedAt).sort();
      coverage.push({ ruleId: rule.id, scopeAlias, state, missing, observedFrom });
      const ref = (kind: ResourceRef["kind"], alias: string): ResourceRef => ({
        ...{ kind, alias, scopeAlias, environment },
      });
      const results = isReadable
        ? rule.check({
            ...{ profile, scopeAlias, environment, ref },
            items: <K extends SectionKind>(kind: K) =>
              (sections.find((s) => s.kind === kind)?.items ?? []) as readonly Item<K>[],
          })
        : [notObserved(rule, ref(rule.scope, scopeAlias))];
      const evidence = sections.map(toEvidence);
      for (const result of results) {
        const one = observed(profile, rule, scopeAlias, result, evidence, missing);
        const before = findings.get(one.findingRef);
        findings.set(one.findingRef, before === undefined ? one : merge(one, before));
      }
      // Part of a list was read, and what was read is fine. The rest may not be.
      if (state === "partial") {
        const rest = notObserved(rule, ref(rule.scope, scopeAlias));
        const one = observed(profile, rule, scopeAlias, rest, evidence, missing);
        findings.set(one.findingRef, one);
      }
    }
  }
  times.sort();
  const content = {
    ...{ schema: "security-report/1" as const, projectKey, environment, evidenceClass },
    ruleSetVersion: version,
    profileDigest: profileDigest(profile),
    snapshotDigest: snapshotDigest(snapshot),
    observedFrom: times[0] ?? null,
    observedTo: times.at(-1) ?? null,
    evaluatedAt: new Date(now).toISOString(),
    findings: [...findings.values()].sort((a, b) => (a.findingRef < b.findingRef ? -1 : 1)),
    coverage,
  };
  return sealReport(content);
}

export function sealReport(content: Omit<Report, "digest">): Report {
  return { ...content, digest: structuredDigest("cloudflare-security-report/v1", content) };
}

/**
 * Several items can show the same condition. A failure says more than a doubt, and the worst one
 * stays. The order in which the provider lists them does not matter.
 */
function ranksAbove(a: Observed, b: Observed): boolean {
  if (a.result !== b.result) return a.result === "fail";
  const [i, j] = [a, b].map(({ severity }) => SEVERITIES.indexOf(severity)) as [number, number];
  if (i !== j) return i > j;
  // The profile can make two severities equal. The rule's own one decides who may accept it.
  const [k, l] = [a, b].map((one) => SEVERITIES.indexOf(one.ruleSeverity)) as [number, number];
  return k === l ? canonicalize(a.actual) < canonicalize(b.actual) : k > l;
}

/** One finding for both. Nothing is dropped, so that accepting one does not hide the other. */
function merge(a: Observed, b: Observed): Observed {
  const [first, second] = ranksAbove(a, b) ? [a, b] : [b, a];
  const others = [...first.others, second.actual, ...second.others]
    .map((actual) => ({ actual, key: canonicalize(actual) }))
    .sort((x, y) => (x.key < y.key ? -1 : 1))
    .map(({ actual }) => actual);
  return { ...first, others };
}

export const NOT_OBSERVED = "not_observed";
const notObserved = (_: Pick<Rule<never>, "id">, resource: ResourceRef): CheckResult => ({
  ...{ resource, condition: NOT_OBSERVED, result: "unknown", basis: "item" },
  ...{ actual: {}, expected: {} },
});

const toEvidence = ({ kind, operationId, receipt, observedAt }: Section): Evidence => {
  if (receipt === null) throw new TypeError("a section that was read has a receipt");
  return { section: kind, operationId, receipt, observedAt };
};

function observed<Profile extends ProfileBase>(
  profile: Profile,
  rule: Rule<Profile>,
  scopeAlias: string,
  check: CheckResult,
  evidence: readonly Evidence[],
  missing: readonly string[],
): Observed {
  const { resource, condition, actual, expected } = check;
  const ruleSeverity = check.severity ?? rule.severity;
  const change = profile.severities.find((s) => s.ruleId === rule.id);
  const isDoubtful = check.basis === "list" && missing.length > 0;
  return {
    findingRef: findingRefOf(profile.projectKey, rule.id, resource, condition),
    rule: { id: rule.id, version: rule.version },
    ...{ resource, scopeAlias, condition },
    result: isDoubtful ? "unknown" : check.result,
    ...{ severity: change?.severity ?? ruleSeverity, ruleSeverity, confidence: rule.confidence },
    ...{ why: rule.why, actual, others: [], expected },
    remediationRef: rule.remediationRef,
    ...{ evidence, missing: check.result === "unknown" || isDoubtful ? missing : [] },
    retest: { sections: rule.sections, condition, expected },
  };
}

/** Whether two observations say the same, apart from when they were made. */
export const saysTheSame = (a: Observed, b: Observed): boolean => {
  const said = ({ rule, resource, condition, result, ruleSeverity, ...one }: Observed) =>
    canonicalize([
      ...[rule, refKey(resource), condition, result, ruleSeverity],
      ...[one.actual, one.others, one.expected],
    ]);
  return said(a) === said(b);
};
