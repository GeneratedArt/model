import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { decide, type EligibilityRequest, type RightsGraph } from "../../rights/src/index.ts";

/** Project the verified #7 receipt into the offline Python candidate audit contract. */
export function derivativeEvidence(
  graph: RightsGraph,
  request: EligibilityRequest,
  revision: string,
) {
  const receipt = decide(graph, request);
  const node = graph.nodes.find(({ id }) => id === request.subject);
  const territory = receipt.context.territory;
  if (node?.digest !== revision || territory === null || receipt.graphDigest === null) {
    throw new Error("derivative_revision_unverified");
  }
  return {
    subject: receipt.subject,
    revision,
    purpose: receipt.purpose,
    territory,
    policy: receipt.policyVersion,
    graph_digest: receipt.graphDigest,
    digest: structuredDigest("creative-rights-decision/1", receipt),
    outcome: receipt.outcome,
    evaluated_at: receipt.evaluatedAt,
    expires_at: receipt.validUntil,
  };
}
