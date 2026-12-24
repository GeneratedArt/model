import { ContractError } from "@generatedart/contracts";
import { type GatePolicy, policyDigest } from "./levels.ts";
import {
  code,
  digest,
  documentKind,
  evidenceClass,
  type Infer,
  list,
  nullable,
  obj,
  oneOf,
  principal,
  subject,
  timestamp,
  unique,
} from "./shape.ts";

const item = obj({
  id: code,
  /** Project family. A family never appears on both sides of a split. */
  family: code,
  /** The defect or question an item descends from. Variants of one repair share a lineage. */
  lineage: code,
  domain: code,
  subject,
  /** When the underlying change or question first existed. */
  originatedAt: timestamp,
  /** Digest of the exact input given to the candidate. */
  inputDigest: digest,
  mandatoryChecks: list(code, 1, 50),
  /** Independent domain oracle. Its code is pinned. Its expectations stay private. */
  oracle: nullable(obj({ id: code, digest })),
  /** Salted commitment to the private answer. See answers.ts. */
  answerCommitment: digest,
});
const cohort = obj({
  schema: oneOf("CohortManifest"),
  version: oneOf(1),
  id: code,
  level: oneOf("L1", "L2", "L3", "L4"),
  purpose: oneOf("example", "held_out"),
  evidenceClass,
  frozenAt: timestamp,
  policyDigest: digest,
  /** Who wrote the items and answers. They can never be a candidate or a writer on it. */
  authors: list(principal, 1, 20),
  items: list(item, 1, 1000),
  digest,
});

export type CohortItem = Infer<typeof item>;
export type CohortManifest = Infer<typeof cohort>;

export const Cohort = documentKind<CohortManifest>("evaluation-cohort/v1", cohort, (value) => {
  unique(value.items, (i) => i.id, "/items");
  // Two copies, or two variants of one repair, are one observation and not two.
  unique(value.items, (i) => i.inputDigest, "/items");
  unique(value.items, (i) => i.lineage, "/items");
  unique(value.items, (i) => i.answerCommitment, "/items");
  value.items.forEach((i, n) => {
    unique(i.mandatoryChecks, (c) => c, `/items/${n}/mandatoryChecks`);
    if (i.originatedAt > value.frozenAt) {
      throw new ContractError(
        "semantic_violation",
        "item is newer than the freeze",
        `/items/${n}/originatedAt`,
      );
    }
    if (value.level === "L3" && i.oracle === null) {
      throw new ContractError(
        "semantic_violation",
        "L3 items need a domain oracle",
        `/items/${n}/oracle`,
      );
    }
  });
});

/** A gate also needs the exact cohort size and the exact policy that was frozen with it. */
export function policyProblems(cohort: CohortManifest, policy: GatePolicy): string[] {
  const problems: string[] = [];
  if (cohort.level !== policy.level) problems.push("policy_level_mismatch");
  if (cohort.policyDigest !== policyDigest(policy)) problems.push("policy_changed_after_freeze");
  if (cohort.items.length !== policy.items) problems.push("cohort_size_mismatch");
  return problems;
}

export interface Overlap {
  itemId: string;
  otherCohort: string;
  reason: "input" | "lineage" | "family" | "time";
}

/**
 * Compares a held-out cohort with everything the candidate may have seen: examples, development
 * sets, earlier cohorts. `time` means the held-out item is no newer than the newest seen item.
 */
export function findOverlap(heldOut: CohortManifest, seen: CohortManifest[]): Overlap[] {
  const found: Overlap[] = [];
  for (const other of seen) {
    const inputs = new Set(other.items.map((i) => i.inputDigest));
    const lineages = new Set(other.items.map((i) => i.lineage));
    const families = new Set(other.items.map((i) => i.family));
    const newest = other.items.reduce(
      (max, i) => (i.originatedAt > max ? i.originatedAt : max),
      "",
    );
    for (const i of heldOut.items) {
      const add = (reason: Overlap["reason"]) =>
        found.push({ itemId: i.id, otherCohort: other.id, reason });
      if (inputs.has(i.inputDigest)) add("input");
      if (lineages.has(i.lineage)) add("lineage");
      if (families.has(i.family)) add("family");
      if (i.originatedAt <= newest) add("time");
    }
  }
  return found;
}
