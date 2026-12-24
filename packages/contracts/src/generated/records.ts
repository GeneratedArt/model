/* Generated from packages/contracts/schemas/records.v1.schema.json by `pnpm gen:types`. Do not edit. */

/**
 * Shared evidence records, version 1. All objects are closed. Every property is required; an unknown value is an explicit null.
 */
export type EvidenceRecordV1 = SourceRef | Claim | Task | Receipt | Decision;
/**
 * Project namespace. Records from different projects never resolve to each other.
 */
export type ProjectId = string;
/**
 * Ordered from least to most restricted.
 */
export type Classification = "public" | "internal" | "private" | "restricted";
/**
 * Version of the policy in force when the record was made.
 */
export type PolicyVersion = string;
/**
 * UTC with exactly millisecond precision, so one instant has one spelling.
 */
export type Timestamp = string;
/**
 * Opaque actor identifier. Never an email address, wallet or legal name.
 */
export type PrincipalId = string;
/**
 * Lowercase SHA-256 with an algorithm prefix.
 */
export type Sha256 = string;
/**
 * Full commit SHA. Branches, tags and abbreviations are not revisions.
 */
export type GitRevision = string;
/**
 * Repository-relative POSIX path. Traversal is rejected by the semantic validator.
 */
export type RelativePath = string;
/**
 * Low-cardinality reason. Never free text.
 */
export type ReasonCode = string;
/**
 * Bounded principal types. One principal acts in one role per record.
 */
export type Role = "reader" | "writer" | "runner" | "verifier" | "owner";
/**
 * Only pass is success. Every other value keeps the reason it is not.
 */
export type Outcome =
  "pass" | "fail" | "skip" | "incomplete" | "missing" | "advisory" | "blocked" | "denied" | "cancelled" | "timeout";

/**
 * Resolves one piece of evidence to an immutable revision and location.
 */
export interface SourceRef {
  schema: "SourceRef";
  schemaVersion: 1;
  id: string;
  project: ProjectId;
  classification: Classification;
  policyVersion: PolicyVersion;
  createdAt: Timestamp;
  provenance: Provenance;
  origin: GitOrigin | DocumentOrigin | CiOrigin;
  /**
   * Digest of the exact located bytes.
   */
  content: {
    digest: Sha256;
    byteLength: number;
    mediaType: string;
  };
  digest: Sha256;
}
export interface Provenance {
  producer: PrincipalId;
  method: "human" | "deterministic" | "model" | "imported";
  /**
   * synthetic evidence can never support a claim about real behaviour, capacity or qualification.
   */
  evidenceClass: "synthetic" | "observed";
  /**
   * Digests of the records or artifacts this was produced from.
   *
   * @maxItems 1000
   */
  derivedFrom: Sha256[];
}
export interface GitOrigin {
  kind: "git";
  subject: Subject;
  /**
   * Both lines null means the whole file.
   */
  locator: {
    path: RelativePath;
    blobSha: GitRevision;
    startLine: number | null;
    endLine: number | null;
  };
}
/**
 * The exact repository revision a record is about. repositoryId survives renames; repository is for people.
 */
export interface Subject {
  repositoryId: number;
  repository: string;
  revision: GitRevision;
}
export interface DocumentOrigin {
  kind: "document";
  provider: "drive" | "local" | "synthetic";
  documentId: string;
  /**
   * Provider revision ID, or the digest of the exported bytes.
   */
  revision: string;
  /**
   * Half-open byte offsets into the exported document. When set, content describes only those bytes.
   */
  locator: {
    tab: string | null;
    range: string | null;
    startOffset: number | null;
    endOffset: number | null;
  };
}
export interface CiOrigin {
  kind: "ci";
  subject: Subject;
  locator: {
    workflow: RelativePath;
    runId: number;
    attempt: number;
    job: string;
    artifact: string;
    member: RelativePath | null;
  };
}
/**
 * One atomic statement with the evidence it rests on.
 */
export interface Claim {
  schema: "Claim";
  schemaVersion: 1;
  id: string;
  project: ProjectId;
  classification: Classification;
  policyVersion: PolicyVersion;
  createdAt: Timestamp;
  provenance: Provenance;
  subject: Subject | null;
  statement: string;
  kind: "fact" | "inference" | "conflict" | "gap";
  /**
   * How strongly the evidence supports a statement about a system.
   */
  basis: "documented" | "implemented" | "configured" | "observed" | "exercised" | "conflicting" | "unknown";
  status: "received" | "validated" | "sanitized" | "pending" | "approved" | "quarantined" | "superseded" | "revoked";
  confidence: "low" | "medium" | "high";
  /**
   * @maxItems 1000
   */
  evidence: EvidenceLink[];
  /**
   * @maxItems 1000
   */
  supersedes: RecordLink[];
  expiresAt: Timestamp | null;
  digest: Sha256;
}
/**
 * Pins a SourceRef by identity and content, so a changed source is detectable.
 */
export interface EvidenceLink {
  sourceId: string;
  sourceDigest: Sha256;
}
export interface RecordLink {
  id: string;
  digest: Sha256;
}
/**
 * An immutable unit of work. Lease, attempt and worktree state live in the orchestrator, not here.
 */
export interface Task {
  schema: "Task";
  schemaVersion: 1;
  id: string;
  project: ProjectId;
  classification: Classification;
  policyVersion: PolicyVersion;
  createdAt: Timestamp;
  provenance: Provenance;
  subject: Subject;
  title: string;
  profile: PrincipalId;
  role: "reader" | "writer" | "runner" | "verifier";
  purpose: ReasonCode;
  /**
   * @maxItems 1000
   */
  dependsOn: string[];
  /**
   * Named approvals that must be resolved before scheduling.
   *
   * @maxItems 1000
   */
  gates: ReasonCode[];
  /**
   * Exact files, or directories ending in a slash. Globs are not supported.
   *
   * @maxItems 1000
   */
  fileScopes: RelativePath[];
  /**
   * @maxItems 1000
   */
  allowedTools: ReasonCode[];
  /**
   * null means unbudgeted, which a policy may refuse. It never means unlimited permission.
   */
  limits: {
    timeoutMs: number;
    maxAttempts: number;
    maxTokens: number | null;
    maxCostMicros: number | null;
  };
  requiresReview: boolean;
  digest: Sha256;
}
/**
 * What was attempted, by whom, against which revision, and what was observed.
 */
export interface Receipt {
  schema: "Receipt";
  schemaVersion: 1;
  id: string;
  project: ProjectId;
  classification: Classification;
  policyVersion: PolicyVersion;
  createdAt: Timestamp;
  provenance: Provenance;
  subject: Subject;
  task: RecordLink | null;
  actor: Actor;
  action: ReasonCode;
  outcome: Outcome;
  reasonCode: ReasonCode | null;
  attempt: number;
  leaseEpoch: number | null;
  startedAt: Timestamp;
  finishedAt: Timestamp;
  patchDigest: Sha256 | null;
  /**
   * @maxItems 1000
   */
  checks: {
    id: string;
    required: boolean;
    outcome: Outcome;
  }[];
  /**
   * @maxItems 1000
   */
  artifacts: {
    name: string;
    digest: Sha256;
    byteLength: number;
  }[];
  digest: Sha256;
}
export interface Actor {
  id: PrincipalId;
  role: Role;
}
/**
 * An independent judgement bound to one digest.
 */
export interface Decision {
  schema: "Decision";
  schemaVersion: 1;
  id: string;
  project: ProjectId;
  classification: Classification;
  policyVersion: PolicyVersion;
  createdAt: Timestamp;
  provenance: Provenance;
  subject: Subject | null;
  kind: "review" | "admission" | "policy" | "promotion" | "revocation";
  verdict: "approve" | "reject" | "quarantine" | "revoke" | "abstain";
  /**
   * The exact digest decided on. A new digest needs a new decision.
   */
  target: {
    digest: Sha256;
    authoredBy: PrincipalId;
  };
  decidedBy: Actor;
  /**
   * @minItems 1
   * @maxItems 1000
   */
  reasons: [ReasonCode, ...ReasonCode[]];
  /**
   * @maxItems 1000
   */
  evidence: RecordLink[];
  expiresAt: Timestamp | null;
  digest: Sha256;
}
