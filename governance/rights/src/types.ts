/** Purposes present in the published ArtworkManifest v1 contract. */
export const PURPOSES = [
  "index",
  "evaluate",
  "display",
  "exhibit",
  "commercial",
  "physical-reproduction",
  "redistribute",
  "training",
] as const;

/** The policy also evaluates distinct uses outside the ArtworkManifest v1 projection. */
export const RIGHTS_PURPOSES = [
  ...PURPOSES,
  "cite",
  "image-study",
  "transform",
  "audio-use",
  "store",
  "publish",
  "commercial-publication",
] as const;
export type Purpose = (typeof RIGHTS_PURPOSES)[number];
export type Outcome = "eligible" | "denied" | "pending_review";

export type NodeKind =
  | "platform-software"
  | "artist-source"
  | "output"
  | "dependency"
  | "asset"
  | "texture"
  | "font"
  | "model-weights"
  | "dataset"
  | "derivative";

export interface RightsNode {
  id: string;
  kind: NodeKind;
  material: "synthetic" | "cleared" | "third-party";
  digest?: string;
  title?: string;
  durableCopies?: boolean;
}

export interface RightsEdge {
  from: string;
  to: string;
  relation: "contains" | "uses" | "derived-from" | "rendered-by" | "trained-on";
}

export interface Evidence {
  ref: string;
  digest: string;
  verification: "unverified" | "verified" | "disputed";
  verifiedBy?: string;
  verifiedAt?: string;
}

export interface Notice {
  required: boolean;
  text?: string;
}

export interface Grant {
  id: string;
  subject: string;
  basis: {
    type:
      | "agreement"
      | "artist-statement"
      | "license"
      | "public-domain"
      | "platform-default"
      | "public-url"
      | "unknown";
    identifier?: string;
  };
  recordedBy: string;
  permits: Purpose[];
  prohibits: Purpose[];
  evidence: Evidence[];
  validFrom: string;
  expiresAt: string | null;
  limits?: { territories?: string[]; venues?: string[]; maxCopies?: number };
  attribution: Notice;
  aiDisclosure: Notice;
  conditions?: string[];
  retention: { daysAfterEnd: number | null };
}

export interface RightsEvent {
  id: string;
  kind: "withdraw" | "dispute" | "takedown" | "quarantine" | "resolve";
  target: { type: "node" | "grant" | "event"; id: string };
  at: string;
  actor: string;
  reason: string;
  evidenceDigest?: string;
}

export interface RightsGraph {
  schemaVersion: "rights-graph/1";
  graphId: string;
  nodes: RightsNode[];
  edges: RightsEdge[];
  grants: Grant[];
  events: RightsEvent[];
}

export interface RequestContext {
  territory?: string;
  venue?: string;
  /** Total copies including this request, not just the new ones. */
  copies?: number;
}

/** A request context with nothing left out. Null means not stated. */
export interface StatedContext {
  territory: string | null;
  venue: string | null;
  copies: number | null;
}

export interface EligibilityRequest {
  subject: string;
  purpose: Purpose;
  /** UTC instant, `YYYY-MM-DDTHH:MM:SS.mmmZ`. Always explicit: the policy never reads a clock. */
  at: string;
  context?: RequestContext;
}

export interface Reason {
  node: string;
  outcome: Outcome;
  code: string;
  grant?: string;
}

export interface Obligation {
  node: string;
  kind: "attribution" | "ai-disclosure" | "condition";
  text: string;
}

export interface EligibilityDecision {
  schemaVersion: "eligibility-decision/2";
  policyVersion: string;
  graphDigest: string | null;
  subject: string;
  purpose: string;
  /** What was asked about. The answer holds for this and nothing else. */
  context: StatedContext;
  evaluatedAt: string;
  validUntil: string | null;
  outcome: Outcome;
  reasons: Reason[];
  obligations: Obligation[];
}
