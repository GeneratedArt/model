import { decide, PURPOSES } from "@generatedart/rights";
import type { RightsGraph } from "@generatedart/rights";
import type { Rights } from "./generated/manifest.ts";

/** Record what the rights graph says about a subject at one instant, for every purpose. */
export function rightsSnapshot(
  graph: RightsGraph,
  subject: string,
  at: string,
  license: string | null = null,
): Rights {
  const decisions = PURPOSES.map((purpose) => decide(graph, { subject, purpose, at }));
  const notices = (kind: string) => {
    const all = decisions.flatMap((d) => d.obligations.filter((o) => o.kind === kind));
    return [...new Set(all.map((o) => o.text))].sort().join("; ") || null;
  };
  return {
    subject,
    graphDigest: decisions[0]?.graphDigest ?? null,
    policyVersion: decisions[0]?.policyVersion ?? null,
    license,
    attribution: notices("attribution"),
    aiDisclosure: notices("ai-disclosure"),
    uses: decisions.map((d, i) => ({
      purpose: PURPOSES[i] ?? "index",
      outcome: d.outcome,
      evaluatedAt: d.evaluatedAt,
      validUntil: d.validUntil,
    })),
  };
}
