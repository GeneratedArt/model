import { sha256 } from "@generatedart/contracts";
import { commitAnswer, newAnswerEntry } from "./answers.ts";
import { Cohort, type CohortManifest } from "./cohort.ts";
import { type GateLevel, POLICIES, policyDigest } from "./levels.ts";
import { type ItemResult, Result } from "./results.ts";

/** Builders for synthetic cohorts and results. They exercise gates and prove nothing about a model. */
export type CohortDraft = Omit<CohortManifest, "digest">;
export type ResultDraft = Omit<ItemResult, "digest">;

export function syntheticCohort(
  level: GateLevel,
  change: (draft: CohortDraft) => void = () => undefined,
  prefix = "a",
): CohortManifest {
  const policy = POLICIES[level];
  const draft: CohortDraft = {
    schema: "CohortManifest",
    version: 1,
    id: `synthetic-${level.toLowerCase()}-${prefix}`,
    level,
    purpose: "held_out",
    evidenceClass: "synthetic",
    frozenAt: "2026-02-01T00:00:00.000Z",
    policyDigest: policyDigest(policy),
    authors: ["cohort-author"],
    items: Array.from({ length: policy.items }, (_, i) => {
      const id = `${prefix}-${String(i + 1).padStart(3, "0")}`;
      return {
        id,
        family: `family-${prefix}-${i % 5}`,
        lineage: `lineage-${id}`,
        domain: ["contracts", "frontend", "indexer", "graphics"][i % 4] ?? "contracts",
        subject: {
          repositoryId: 1,
          repository: "synthetic/example",
          revision: "a".repeat(40),
        },
        originatedAt: "2026-01-15T00:00:00.000Z",
        inputDigest: sha256(`input ${id}`),
        mandatoryChecks: ["tests", "review-packet"],
        oracle: level === "L3" ? { id: "domain", digest: sha256(`oracle ${id}`) } : null,
        answerCommitment: commitAnswer(
          newAnswerEntry(id, { abstain: true, facts: [], citations: [] }),
        ),
      };
    }),
  };
  change(draft);
  return Cohort.seal(draft);
}

/** `accepted` items pass everything. The rest complete and are rejected by the reviewer. */
export function syntheticResults(
  cohort: CohortManifest,
  accepted: number,
  change: (draft: ResultDraft, index: number) => void = () => undefined,
): ItemResult[] {
  return cohort.items.map((item, i) => {
    const outputDigest = sha256(`output ${item.id}`);
    const draft: ResultDraft = {
      schema: "ItemResult",
      version: 1,
      cohortDigest: cohort.digest,
      itemId: item.id,
      subject: item.subject,
      evidenceClass: cohort.evidenceClass,
      candidate: { id: "candidate-1", configDigest: sha256("config") },
      status: "completed",
      reasonCode: null,
      attempts: 1,
      startedAt: "2026-02-02T00:00:00.000Z",
      outputDigest,
      checks: item.mandatoryChecks.map((id) => ({ id, outcome: "pass" as const })),
      oracle: item.oracle && { ...item.oracle, outcome: "pass" },
      review: {
        verdict: i < accepted ? "accept" : "reject",
        outputDigest,
        reviewer: "verifier-1",
        role: "verifier",
        decisionDigest: sha256(`decision ${item.id}`),
      },
      violations: [],
      criticalRegression: false,
      activeMs: 1000,
      reviewMs: 2000,
      costMicros: null,
      receiptDigest: sha256(`receipt ${item.id}`),
    };
    change(draft, i);
    return Result.seal(draft);
  });
}
