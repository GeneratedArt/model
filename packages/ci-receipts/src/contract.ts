import {
  sealRecord,
  type Classification,
  type Outcome,
  type Receipt,
} from "@generatedart/contracts";
import { assess } from "./collector.ts";
import { checkProvider, type Expectation, type ProviderRecord } from "./identity.ts";
import { Reject } from "./reject.ts";
import { ReceiptStore, type Observation } from "./store.ts";

export interface ReceiptFacts {
  project: string;
  classification: Classification;
  policyVersion: string;
  /** Who recorded it, and which runner did the work. Both are host records. */
  producer: string;
  runner: string;
  /** Nothing here can tell a fixture from a real run, so the host has to say. */
  evidenceClass: "synthetic" | "observed";
  now: number;
}

/**
 * One CI job as a shared `Receipt`. Checks are named by `assertionId`, which is
 * the same in every run of the same test. `observations` comes from the store
 * and is null when there is no usable evidence.
 *
 * The receipt never copies the provider's conclusion. A green job whose results
 * are missing gives `missing`, and a red job is never a pass.
 */
export function toReceipt(
  want: Expectation,
  provider: ProviderRecord,
  required: readonly string[],
  observations: readonly Observation[] | null,
  facts: ReceiptFacts,
): Receipt {
  const binding = checkProvider(want, provider);
  if (
    facts.evidenceClass !== binding.evidenceClass ||
    observations?.some(
      (row) =>
        row.artifactDigest !== binding.artifactDigest ||
        row.evidenceClass !== binding.evidenceClass,
    )
  )
    throw new Reject("PRODUCER_BINDING_MISMATCH");
  const { verdict } = assess(want, required, observations);
  const seen = new Map((observations ?? []).map((o) => [o.assertionId, o.outcome]));
  const wanted = new Set(required);
  const checks = [...new Set([...wanted, ...seen.keys()])].sort().map((id) => ({
    id,
    required: wanted.has(id),
    outcome: seen.get(id) ?? ("missing" as const),
  }));
  const [outcome, reasonCode]: [Outcome, string | null] =
    observations === null
      ? ["missing", "no_usable_evidence"]
      : want.advisory
        ? ["advisory", "advisory_job"]
        : verdict === "verified-pass" || verdict === "synthetic-pass"
          ? provider.run.conclusion === "success"
            ? ["pass", null]
            : ["incomplete", "conclusion_disagrees"]
          : verdict === "fail"
            ? ["fail", "check_failed"]
            : ["incomplete", "inventory_not_proven"];
  const at = (ms: number) => new Date(ms).toISOString();
  const artifact = observations?.[0]?.artifactDigest;
  return sealRecord<"Receipt">({
    schema: "Receipt",
    schemaVersion: 1,
    id: `rcp_ci-${ReceiptStore.runKey(want).slice("sha256:".length, "sha256:".length + 40)}`,
    project: facts.project,
    classification: facts.classification,
    policyVersion: facts.policyVersion,
    createdAt: at(facts.now),
    provenance: {
      producer: facts.producer,
      method: "imported",
      evidenceClass: facts.evidenceClass,
      derivedFrom: artifact === undefined ? [] : [artifact],
    },
    subject: {
      repositoryId: want.repositoryId,
      repository: want.repository,
      revision: want.testedSha,
    },
    task: null,
    actor: { id: facts.runner, role: "runner" },
    action: "ci_job",
    outcome,
    reasonCode,
    attempt: want.attempt,
    leaseEpoch: null,
    startedAt: at(provider.run.attemptStartedAt),
    finishedAt: at(provider.run.attemptEndedAt),
    patchDigest: want.patchDigest,
    checks,
    artifacts: [],
  });
}
