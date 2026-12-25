import { type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type Context,
  refKey,
  type ResourceKind,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import type { Item, SectionKind } from "./snapshot.ts";

export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const isAtLeast = (severity: Severity, least: Severity): boolean =>
  SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(least);

/** A sanitized field value. Text is always a code or an alias. Null means unknown or absent. */
export type Value = string | number | boolean | null | readonly string[];
export type Values = Readonly<Record<string, Value>>;

/** One answer of a rule about one resource. */
export interface CheckResult {
  readonly resource: ResourceRef;
  /** What is wrong, as a stable name. It is part of the finding's identity. */
  readonly condition: string;
  /** `unknown` when a field that matters could not be read. */
  readonly result: "fail" | "unknown";
  /**
   * `list` when the answer depends on having seen everything, such as "the rule is missing". It
   * is unknown when only part of the list was read.
   */
  readonly basis: "item" | "list";
  readonly actual: Values;
  readonly expected: Values;
  /** When one condition is worse than the rule's usual severity, or milder. */
  readonly severity?: Severity;
}

export interface RuleInput<Profile> {
  readonly profile: Profile;
  readonly scopeAlias: string;
  readonly environment: Context["environment"];
  readonly items: <K extends SectionKind>(kind: K) => readonly Item<K>[];
  /** Names a thing in this scope, for something that should exist and does not. */
  readonly ref: (kind: ResourceKind, alias: string) => ResourceRef;
}

/** A pure function over a snapshot and the project's own requirements. */
export interface Rule<Profile> {
  /** Stable forever, for example `cf.tls.ssl_mode`. */
  readonly id: string;
  /** Rises with any change to what the rule finds. */
  readonly version: number;
  readonly family: string;
  readonly severity: Severity;
  readonly confidence: "high" | "medium";
  /** Why it matters, written by us and not taken from any configuration. */
  readonly why: string;
  readonly remediationRef: string;
  /** Every section it needs. Without one of them its answer is unknown. */
  readonly sections: readonly SectionKind[];
  /** Whether the scopes are zones or accounts. */
  readonly scope: "zone" | "account";
  /** The scopes that the profile has requirements for. */
  scopes(profile: Profile): readonly string[];
  /** Every scope of that kind in the profile, also those without a requirement. */
  known(profile: Profile): readonly string[];
  check(input: RuleInput<Profile>): readonly CheckResult[];
}

export interface RuleSet<Profile> {
  /** Digest over every rule's ID, version, severity, sections and text. */
  readonly version: Sha256;
  readonly rules: readonly Rule<Profile>[];
}

export function ruleSet<Profile>(rules: readonly Rule<Profile>[]): RuleSet<Profile> {
  if (new Set(rules.map((rule) => rule.id)).size !== rules.length) {
    throw new TypeError("a rule is registered twice");
  }
  const listed = rules
    .map(({ id, version, family, severity, confidence, why, remediationRef, sections, scope }) => ({
      ...{ id, version, family, severity, confidence, why, remediationRef, sections, scope },
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return { version: structuredDigest("cloudflare-security-rules/v1", listed), rules };
}

/** Where a claim comes from. */
export interface Evidence {
  readonly section: SectionKind;
  readonly operationId: string;
  readonly receipt: Sha256;
  readonly observedAt: string;
}

/** What one evaluation says about one condition. */
export interface Observed {
  readonly findingRef: string;
  readonly rule: { readonly id: string; readonly version: number };
  readonly resource: ResourceRef;
  /** The zone or account whose sections were read. */
  readonly scopeAlias: string;
  readonly condition: string;
  readonly result: "fail" | "unknown";
  readonly severity: Severity;
  /** Severity before the profile changed it. It decides who may accept the risk. */
  readonly ruleSeverity: Severity;
  readonly confidence: "high" | "medium";
  readonly why: string;
  readonly actual: Values;
  /**
   * What other items with the same condition show, such as a second rule that skips the firewall.
   * Empty values stand for one that could not be read.
   */
  readonly others: readonly Values[];
  readonly expected: Values;
  readonly remediationRef: string;
  /** Empty only when nothing could be read, and then the result is `unknown`. */
  readonly evidence: readonly Evidence[];
  /** What was not seen, for example `waf_rules: not_entitled`. */
  readonly missing: readonly string[];
  /** How anyone can check it again. */
  readonly retest: {
    readonly sections: readonly SectionKind[];
    readonly condition: string;
    readonly expected: Values;
  };
}

/** Same rule, resource and condition in the same project: the same finding, also next month. */
export const findingRefOf = (
  projectKey: string,
  ruleId: string,
  resource: ResourceRef,
  condition: string,
): string =>
  `fnd_${structuredDigest("cloudflare-finding/v1", [
    ...[projectKey, ruleId, refKey(resource), condition],
  ]).slice(7, 39)}`;

export interface RuleCoverage {
  readonly ruleId: string;
  /** Null when the profile and the snapshot name nothing that this rule could check. */
  readonly scopeAlias: string | null;
  /** `complete` is the only state in which no finding means that nothing is wrong. */
  readonly state: "complete" | "partial" | "none";
  readonly missing: readonly string[];
  /** The oldest reading behind it. Null when nothing was read. */
  readonly observedFrom: string | null;
}

export interface Report {
  readonly schema: "security-report/1";
  readonly projectKey: string;
  readonly environment: Context["environment"];
  readonly evidenceClass: "synthetic" | "observed";
  readonly ruleSetVersion: Sha256;
  readonly profileDigest: Sha256;
  readonly snapshotDigest: Sha256;
  /** The oldest and newest reading that was used. Null when nothing was. */
  readonly observedFrom: string | null;
  readonly observedTo: string | null;
  readonly evaluatedAt: string;
  readonly findings: readonly Observed[];
  readonly coverage: readonly RuleCoverage[];
  readonly digest: Sha256;
}

/** What the engine itself needs from a profile. The rules read the rest. */
export interface ProfileBase {
  readonly projectKey: string;
  readonly environment: Context["environment"];
  readonly severities: readonly SeverityChange[];
}
export interface SeverityChange {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly owner: string;
  readonly reason: string;
}
