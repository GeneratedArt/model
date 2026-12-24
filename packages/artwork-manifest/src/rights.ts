import { decide, PURPOSES } from "@generatedart/rights";
import type { RightsGraph } from "@generatedart/rights";
import type { Rights } from "./generated/manifest.ts";

/**
 * Record what the rights graph says about a subject at one instant, for every purpose, and
 * what each use owes. A manifest accepts only the snapshot of its own project, so the rights
 * node of a released work carries the project ID. */
export function rightsSnapshot(
  graph: RightsGraph,
  subject: string,
  at: string,
  license: string | null = null,
): Rights {
  const decisions = PURPOSES.map((purpose) => decide(graph, { subject, purpose, at }));
  return {
    subject,
    graphDigest: decisions[0]?.graphDigest ?? null,
    policyVersion: decisions[0]?.policyVersion ?? null,
    license,
    uses: decisions.map((d, i) => ({
      purpose: PURPOSES[i] ?? "index",
      outcome: d.outcome,
      evaluatedAt: d.evaluatedAt,
      validUntil: d.validUntil,
      obligations: d.obligations,
    })),
  };
}
