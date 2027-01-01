import {
  decide,
  graphDigest,
  RIGHTS_PURPOSES,
  type Purpose,
  type RightsGraph,
} from "../../rights/src/index.ts";
import { sameHead, type Authority, type GrantRef } from "../../revocation-replay/src/journal.ts";

type Sensitivity = "generic" | "identity" | "location" | "health" | "voice";
type Context = "ordinary" | "community-specific" | "sacred" | "unknown";

export interface Input {
  readonly subject: string;
  readonly revision: string;
  readonly medium: "metadata" | "image" | "sound" | "sensor" | "pattern";
  readonly processing: "raw" | "transformed" | "inferred";
  readonly attributes: readonly Sensitivity[];
  readonly participants: readonly string[];
  readonly context: Context;
  readonly contextReceipt: {
    readonly revision: string;
    readonly approvedBy: string;
    readonly verifiedBy: string;
    readonly purposes: readonly Purpose[];
  } | null;
  readonly sourceGrant: GrantRef;
  readonly participantGrants: readonly GrantRef[];
}

export interface MediaRequest {
  readonly action: Purpose;
  readonly at: string;
  readonly inputs: readonly Input[];
  readonly originalFallback: boolean;
}

const reasons = [
  "missing_scope",
  "source_ineligible",
  "participant_veto",
  "context_review_required",
  "current_authority_unavailable",
  "sensitive_minimization_required",
] as const;
type Reason = (typeof reasons)[number];

export function conformance(
  request: MediaRequest,
  graph: RightsGraph,
  authority: Authority,
  now: () => string = () => request.at,
) {
  const problems = new Set<Reason>();
  const blocked = () => ({
    outcome: "withhold" as const,
    reasons: reasons.filter((reason) => problems.has(reason)),
    fallback:
      request.originalFallback && request.action !== "training"
        ? "original-generic-primitives"
        : null,
    distributedEditions: "separate-review" as const,
  });
  if (
    request.inputs.length === 0 ||
    request.inputs.length > 32 ||
    !RIGHTS_PURPOSES.includes(request.action)
  ) {
    problems.add("missing_scope");
    return blocked();
  }
  try {
    const before = authority(now());
    const seal = graphDigest(graph);
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const used: GrantRef[] = [];
    const deadlines: string[] = [];
    const permits = (grant: GrantRef, subject: string, revision: string) => {
      if (
        grant.subject !== subject ||
        grant.revision !== revision ||
        grant.purpose !== request.action ||
        before.permission(grant) !== "eligible"
      )
        return false;
      const decision = decide(graph, { subject, purpose: request.action, at: before.at });
      if (decision.outcome !== "eligible") return false;
      if (decision.validUntil !== null) deadlines.push(decision.validUntil);
      used.push(grant);
      return true;
    };
    for (const input of request.inputs) {
      if (
        !["metadata", "image", "sound", "sensor", "pattern"].includes(input.medium) ||
        !["raw", "transformed", "inferred"].includes(input.processing) ||
        !["ordinary", "community-specific", "sacred", "unknown"].includes(input.context) ||
        input.participants.length > 32 ||
        input.attributes.length === 0 ||
        input.attributes.some(
          (attribute) =>
            !["generic", "identity", "location", "health", "voice"].includes(attribute),
        )
      ) {
        problems.add("missing_scope");
        continue;
      }
      if (
        input.medium === "metadata" &&
        !["cite", "index", "evaluate", "store"].includes(request.action)
      ) {
        problems.add("missing_scope");
      }
      const revision = nodes.get(input.subject)?.digest;
      if (
        (revision !== undefined && revision !== input.revision) ||
        !permits(input.sourceGrant, input.subject, input.revision)
      )
        problems.add("source_ineligible");
      if (input.context !== "ordinary") {
        const receipt = input.contextReceipt;
        if (
          input.context === "unknown" ||
          receipt === null ||
          receipt.revision !== input.revision ||
          receipt.approvedBy === receipt.verifiedBy ||
          !receipt.approvedBy ||
          !receipt.verifiedBy ||
          !receipt.purposes.includes(request.action)
        )
          problems.add("context_review_required");
      }
      for (const participant of input.participants) {
        const grant = input.participantGrants.find(
          (permission) => permission.subject === participant,
        );
        if (grant === undefined || !permits(grant, participant, input.revision))
          problems.add("participant_veto");
      }
      if (
        input.attributes.some((attribute) => attribute !== "generic") &&
        (input.participants.length === 0 ||
          input.processing !== "transformed" ||
          request.action === "training" ||
          request.action === "commercial-publication")
      ) {
        problems.add("sensitive_minimization_required");
      }
    }
    const after = authority(now());
    if (
      !sameHead(before.head, after.head) ||
      seal !== graphDigest(graph) ||
      deadlines.some((deadline) => after.at >= deadline) ||
      used.some((ref) => after.permission(ref) !== "eligible")
    )
      problems.add("current_authority_unavailable");
  } catch {
    problems.add("current_authority_unavailable");
  }
  return problems.size > 0
    ? blocked()
    : {
        outcome: "permitted" as const,
        reasons: [],
        fallback: null,
        distributedEditions: "separate-review" as const,
      };
}
