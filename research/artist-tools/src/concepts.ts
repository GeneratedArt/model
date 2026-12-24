import { type RecordOf, structuredDigest, validateRecord } from "@generatedart/contracts";

/** Ideas an artist outside the project could one day meet. Each needs its own decision. */
export const CONCEPTS = [
  "onboarding",
  "editor_feedback",
  "shader_debugging",
  "accessible_previews",
  "documentation",
  "bundle_validation",
  "publishing",
  "curation",
  "portfolio_and_exhibition_notes",
] as const;
export type Concept = (typeof CONCEPTS)[number];

export interface ConceptState {
  concept: Concept;
  state: "not_offered" | "may_be_piloted";
  reason: string;
}

/** What an owner decides on. The digest covers the concept, so one decision cannot serve two. */
export interface Proposal {
  concept: Concept;
  documentDigest: string;
  authoredBy: string;
}
export const proposalDigest = ({ concept, documentDigest, authoredBy }: Proposal) =>
  structuredDigest("artist-tools-proposal/v1", { concept, documentDigest, authoredBy });

/** Off unless an owner approved this very concept. A good study result does not switch one on. */
export function conceptState(
  concept: Concept,
  proposal: Proposal | null,
  decision: RecordOf<"Decision"> | null,
  now: Date,
): ConceptState {
  const no = (reason: string): ConceptState => ({ concept, state: "not_offered", reason });
  if (proposal === null || decision === null) return no("no_separate_decision");
  const d = validateRecord(decision) as RecordOf<"Decision">;
  if (d.kind !== "review" || d.verdict !== "approve" || d.decidedBy.role !== "owner") {
    return no("not_approved_by_owner");
  }
  if (d.provenance.method !== "human") return no("not_decided_by_a_person");
  if (proposal.concept !== concept) return no("proposal_is_for_another_concept");
  if (d.target.digest !== proposalDigest(proposal)) return no("decision_is_for_another_proposal");
  // The contract already refuses a decider who is the named author.
  if (d.target.authoredBy !== proposal.authoredBy) return no("decision_names_another_author");
  if (d.createdAt > now.toISOString()) return no("decision_from_the_future");
  if (d.expiresAt === null || d.expiresAt <= now.toISOString()) return no("no_current_end_date");
  return { concept, state: "may_be_piloted", reason: "approved_by_owner" };
}
