import {
  checkApproval,
  type ApprovalFailure,
  type ApprovalKey,
  type NonceStore,
} from "./approvals.ts";
import { isWithin, safeRelativePath } from "./paths.ts";
import type { Budget, LoadedPolicy } from "./policy.ts";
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
/** Weight formats that are pure data. Pickle-based formats run code on load. */
const DATA_ONLY_FORMATS = new Set(["safetensors", "gguf", "tarball", "zip", "binary"]);

export function evaluate(loaded: LoadedPolicy, request: unknown, ctx: TrustedContext): Decision {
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
  for (const requirement of rule.requires ?? []) {
    switch (requirement) {
      case "lease": {
        const lease = ctx.lease;
        if (!lease || lease.project !== ctx.project) return deny("LEASE_MISSING");
        if (path === null) return deny("PATH_REJECTED");
        if (lease.epoch !== ctx.currentLeaseEpoch || !isLive(ctx.now, lease.expiresAt))
          return deny("LEASE_STALE");
        if (!lease.paths.some((p) => isWithin(path, p))) return deny("PATH_OUTSIDE_LEASE");
        if (policy.protectedPaths.some((p) => isWithin(path, p, true))) approvalNeeded = true;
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
        if (!DATA_ONLY_FORMATS.has(p.format)) return deny("FORMAT_CAN_EXECUTE");
        break;
      }
      case "not-author":
        if (!ctx.subjectAuthor || ctx.subjectAuthor === ctx.subject) return deny("SELF_REVIEW");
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
    if (resource.digest !== ctx.observedDigest) return deny("APPROVAL_WRONG_SUBJECT");
    const failure = checkApproval(
      ctx.approval,
      {
        project: ctx.project,
        tool,
        subjectDigest: ctx.observedDigest,
        policyDigest: digest,
        author: ctx.subjectAuthor,
        now: ctx.now,
      },
      ctx.approvalKeys ?? [],
      ctx.revokedApprovals ?? new Set(),
      ctx.nonces,
    );
    if (failure) return deny(failure);
  }
  return { effect: "allow", reason: "ALLOWED", policyDigest: digest };
}
