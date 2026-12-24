import {
  checkApproval,
  type ApprovalFailure,
  type ApprovalKey,
  type NonceStore,
  PRINCIPAL_ID,
} from "./approvals.ts";
import { digestOf } from "./digest.ts";
import { isWithin, matchesPattern, safeRelativePath } from "./paths.ts";
import { isRoutineFile, type Budget, type LoadedPolicy } from "./policy.ts";
import { closed, SHA256, str } from "./shape.ts";

/** What an agent may say. Nothing in here is believed; it only selects a rule. */
export interface CapabilityRequest {
  tool: string;
  operation: string;
  resource: {
    type: string;
    project: string;
    id: string;
    classification: string;
    path?: string;
    digest?: string;
  };
}

export interface Lease {
  project: string;
  paths: string[];
  epoch: number;
  expiresAt: number;
}
export interface ConsentRecord {
  purpose: string;
  expiresAt: number;
  revoked: boolean;
}
export interface ProvenanceRecord {
  expectedDigest: string;
  observedDigest: string;
  format: string;
}
export type IsolationLevel = "none" | "container" | "vm";

/**
 * What the host knows. Built by the orchestrator from its own state, never
 * copied from a request, a document or a model response.
 */
export interface TrustedContext {
  subject: string;
  profile: string;
  project: string;
  now: number;
  halted: boolean;
  /** Where the instruction came from. Anything but a task means injected. */
  instructionOrigin: "task" | "document" | "repository" | "model-output" | "ci-output";
  usage: Budget;
  /** Classification the host assigned to the resource. */
  resourceClassification: string | null;
  lease?: Lease;
  currentLeaseEpoch?: number;
  consent?: ConsentRecord;
  provenance?: ProvenanceRecord;
  /** Who produced the bytes under review or approval. */
  subjectAuthor?: string;
  /** Digest the host computed over the exact bytes about to be acted on. */
  observedDigest?: string;
  /** The review the host has on file for these bytes. */
  review?: { reviewer: string; digest: string; verdict: "approved" | "rejected" };
  isolation?: { level: IsolationLevel; gpu: boolean };
  admissionDigest?: string;
  approval?: unknown;
  approvalKeys?: readonly ApprovalKey[];
  revokedApprovals?: ReadonlySet<string>;
  nonces?: NonceStore;
}

export type Reason =
  | "ALLOWED"
  | "HALTED"
  | "MALFORMED"
  | "HOST_CONTEXT"
  | "INTERNAL_ERROR"
  | "FORBIDDEN_OPERATION"
  | "FORBIDDEN_RESOURCE"
  | "UNKNOWN_TOOL"
  | "TOOL_MISMATCH"
  | "UNKNOWN_PROFILE"
  | "INJECTED_INSTRUCTION"
  | "CROSS_PROJECT"
  | "CLASSIFICATION"
  | "NOT_GRANTED"
  | "BUDGET_EXHAUSTED"
  | "PATH_REJECTED"
  | "LEASE_MISSING"
  | "LEASE_STALE"
  | "PATH_OUTSIDE_LEASE"
  | "CONSENT_MISSING"
  | "CONSENT_STALE"
  | "PROVENANCE_MISSING"
  | "PROVENANCE_MISMATCH"
  | "FORMAT_CAN_EXECUTE"
  | "SELF_REVIEW"
  | "REVIEW_MISSING"
  | "ISOLATION_BLOCKED"
  | "NOT_ADMITTED"
  | ApprovalFailure;

export interface Decision {
  effect: "allow" | "deny";
  reason: Reason;
  policyDigest: string;
}

const requestShape = closed({
  tool: str(undefined, 128),
  operation: str(undefined, 64),
  resource: closed({
    type: str(undefined, 64),
    project: str(undefined, 64),
    id: str(undefined, 512),
    classification: str(undefined, 32),
    "path?": str(undefined, 1024),
    "digest?": str(SHA256),
  }),
});

/** False for a missing clock or expiry, which a plain comparison would let through. */
const isLive = (now: number, expiresAt: number) =>
  Number.isFinite(now) && Number.isFinite(expiresAt) && now < expiresAt;

const ISOLATION_RANK: Record<IsolationLevel, number> = { none: 0, container: 1, vm: 2 };
/**
 * Accepted formats. For weights these are pure data. A PyTorch checkpoint is a
 * zip file with pickle inside, so an archive is never accepted as weights.
 */
const FORMATS: Record<string, readonly string[]> = {
  "model-weights": ["safetensors", "gguf"],
  dependency: ["tarball", "zip"],
  "ci-artifact": ["zip"],
};

/**
 * What a human signs for a change to one file: the content and the place. An
 * approval for a workflow file is then no use for any other path.
 */
export function pathSubject(path: string, contentDigest: string): string {
  return digestOf({ path, content: contentDigest });
}

const isName = (value: unknown) => typeof value === "string" && value !== "";

/** Always returns a decision. An error inside is a refusal that can be recorded. */
export function evaluate(loaded: LoadedPolicy, request: unknown, ctx: TrustedContext): Decision {
  try {
    return decide(loaded, request, ctx);
  } catch {
    return { effect: "deny", reason: "INTERNAL_ERROR", policyDigest: loaded.digest };
  }
}

function decide(loaded: LoadedPolicy, request: unknown, ctx: TrustedContext): Decision {
  const { policy, digest } = loaded;
  const deny = (reason: Reason): Decision => ({ effect: "deny", reason, policyDigest: digest });

  // Read as unknown on purpose: only an explicit false means running, so a host
  // that lost the state is halted. A linter must not simplify this to truthiness.
  const halted: unknown = ctx.halted;
  const running = halted === false;
  if (requestShape(request, "request")) return deny(running ? "MALFORMED" : "HALTED");
  const { tool, operation, resource } = request as CapabilityRequest;

  // Halting must stay possible while halted; everything else stops.
  if (!running && tool !== "runtime.halt") return deny("HALTED");
  if (policy.neverGranted.includes(operation)) return deny("FORBIDDEN_OPERATION");
  if (policy.neverReachable.includes(resource.type)) return deny("FORBIDDEN_RESOURCE");
  // A host that lost its clock or identity cannot vouch for anything else it says.
  if (
    tool !== "runtime.halt" &&
    !(Number.isSafeInteger(ctx.now) && isName(ctx.subject) && isName(ctx.project))
  )
    return deny("HOST_CONTEXT");
  const registered = Object.hasOwn(policy.tools, tool) ? policy.tools[tool] : undefined;
  if (!registered) return deny("UNKNOWN_TOOL");
  if (registered.operation !== operation || !registered.resourceTypes.includes(resource.type)) {
    return deny("TOOL_MISMATCH");
  }
  const principalName = Object.hasOwn(policy.profiles, ctx.profile)
    ? policy.profiles[ctx.profile]
    : undefined;
  const principal = principalName === undefined ? undefined : policy.principals[principalName];
  if (!principal) return deny("UNKNOWN_PROFILE");
  if (ctx.instructionOrigin !== "task") return deny("INJECTED_INSTRUCTION");
  if (resource.project !== ctx.project || !principal.projects.includes(ctx.project))
    return deny("CROSS_PROJECT");

  // The host's label wins. An unlabelled resource, or a request that claims a
  // lower class than the host recorded, is refused rather than downgraded.
  const rank = (c: string | null) => (c === null ? -1 : policy.classifications.indexOf(c));
  const actual = rank(ctx.resourceClassification);
  if (
    actual < 0 ||
    rank(resource.classification) !== actual ||
    actual > rank(principal.maxClassification)
  ) {
    return deny("CLASSIFICATION");
  }

  const rule = principal.allow.find((r) => r.tools.includes(tool));
  if (!rule) return deny("NOT_GRANTED");

  // A principal that has spent its budget must still be able to stop the system.
  if (tool !== "runtime.halt")
    for (const k of ["requests", "bytes", "wallMs"] as const) {
      // A host that forgot to supply usage is treated as out of budget.
      const used = (ctx.usage as Partial<Budget> | undefined)?.[k];
      if (used === undefined || !Number.isFinite(used) || used < 0 || used >= principal.budget[k])
        return deny("BUDGET_EXHAUSTED");
    }

  let path: string | null = null;
  if (resource.path !== undefined) {
    path = safeRelativePath(resource.path);
    if (path === null) return deny("PATH_REJECTED");
  }

  let approvalNeeded = false;
  const names = policy.protectedNames.map((n) => n.toLowerCase());
  for (const requirement of rule.requires ?? []) {
    switch (requirement) {
      case "lease": {
        const lease = ctx.lease;
        if (!lease || lease.project !== ctx.project) return deny("LEASE_MISSING");
        if (path === null) return deny("PATH_REJECTED");
        if (!Number.isSafeInteger(lease.epoch)) return deny("LEASE_STALE");
        if (lease.epoch !== ctx.currentLeaseEpoch || !isLive(ctx.now, lease.expiresAt))
          return deny("LEASE_STALE");
        if (!lease.paths.some((p) => isWithin(path, p))) return deny("PATH_OUTSIDE_LEASE");
        if (
          !isRoutineFile(path) ||
          !policy.openPaths.some((p) => matchesPattern(path, p)) ||
          policy.protectedPaths.some((p) => isWithin(path, p, true)) ||
          path.split("/").some((s) => names.includes(s.toLowerCase()))
        )
          approvalNeeded = true;
        break;
      }
      case "consent":
        if (!ctx.consent) return deny("CONSENT_MISSING");
        if (
          (ctx.consent.revoked as unknown) !== false ||
          !isLive(ctx.now, ctx.consent.expiresAt) ||
          ctx.consent.purpose !== operation
        ) {
          return deny("CONSENT_STALE");
        }
        break;
      case "provenance": {
        const p = ctx.provenance;
        if (!p || !SHA256.test(p.expectedDigest) || !SHA256.test(p.observedDigest))
          return deny("PROVENANCE_MISSING");
        if (p.expectedDigest !== p.observedDigest || resource.digest !== p.expectedDigest)
          return deny("PROVENANCE_MISMATCH");
        const accepted = Object.hasOwn(FORMATS, resource.type) ? FORMATS[resource.type] : undefined;
        if (!accepted?.includes(p.format)) return deny("FORMAT_CAN_EXECUTE");
        break;
      }
      case "not-author":
        if (
          !PRINCIPAL_ID.test(ctx.subject) ||
          !PRINCIPAL_ID.test(ctx.subjectAuthor ?? "") ||
          ctx.subjectAuthor === ctx.subject
        )
          return deny("SELF_REVIEW");
        break;
      case "reviewed":
        if (
          !ctx.review ||
          ctx.review.verdict !== "approved" ||
          !PRINCIPAL_ID.test(ctx.review.reviewer) ||
          ctx.review.reviewer === ctx.subjectAuthor ||
          ctx.review.reviewer === ctx.subject ||
          resource.digest === undefined ||
          ctx.review.digest !== resource.digest
        )
          return deny("REVIEW_MISSING");
        break;
      case "isolation:container":
      case "isolation:vm": {
        const need = requirement === "isolation:vm" ? "vm" : "container";
        const level = ctx.isolation?.level ?? "none";
        const rank = Object.hasOwn(ISOLATION_RANK, level) ? ISOLATION_RANK[level] : 0;
        if (rank < ISOLATION_RANK[need]) return deny("ISOLATION_BLOCKED");
        break;
      }
      case "gpu-isolation":
        if (ctx.isolation?.gpu !== true) return deny("ISOLATION_BLOCKED");
        break;
      case "admission":
        if (!ctx.admissionDigest || ctx.admissionDigest !== resource.digest)
          return deny("NOT_ADMITTED");
        break;
      case "approval":
        approvalNeeded = true;
        break;
      default:
        return deny("NOT_GRANTED");
    }
  }

  if (approvalNeeded) {
    if (!ctx.observedDigest || !ctx.subjectAuthor || !ctx.nonces) return deny("APPROVAL_MISSING");
    // Without the list, a withdrawn approval would look valid.
    if (!(ctx.revokedApprovals instanceof Set)) return deny("HOST_CONTEXT");
    if (resource.digest !== ctx.observedDigest) return deny("APPROVAL_WRONG_SUBJECT");
    const failure = checkApproval(
      ctx.approval,
      {
        project: ctx.project,
        tool,
        subjectDigest: path === null ? ctx.observedDigest : pathSubject(path, ctx.observedDigest),
        policyDigest: digest,
        author: ctx.subjectAuthor,
        reviewer: ctx.review?.reviewer,
        now: ctx.now,
      },
      ctx.approvalKeys ?? [],
      ctx.revokedApprovals,
      ctx.nonces,
    );
    if (failure) return deny(failure);
  }
  return { effect: "allow", reason: "ALLOWED", policyDigest: digest };
}
