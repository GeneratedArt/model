import { type Sha256, sha256 } from "@generatedart/contracts";
import {
  type ApprovalBinding,
  type ApprovalGate,
  type ApprovalUse,
  type Clock,
  type Context,
  type ResourceRef,
  type Risk,
} from "../../core/contracts/index.ts";
import type { EventLog, StepResult, WorkflowEvent } from "./log.ts";
import type { Check, IncidentInput, Patch, PlanInput, Step } from "./records.ts";
import type { BranchPort, Role, SimulatedExecutor, WorkflowPorts } from "./workflow.ts";

// Stand-ins for the parts of other issues. Nothing here leaves the process.

export class MemoryLog implements EventLog {
  readonly events: WorkflowEvent[] = [];
  /** Fails once this many events are stored. */
  full = Infinity;
  append(event: WorkflowEvent): Promise<void> {
    if (this.events.length >= this.full) return Promise.reject(new Error("full"));
    if (event.sequence !== this.events.length) return Promise.reject(new Error("taken"));
    this.events.push(structuredClone(event));
    return Promise.resolve();
  }
}

/** Leases by file, as the orchestrator gives them. */
export class MemoryBranches implements BranchPort {
  readonly leases = new Map<string, Patch & { live: boolean }>();
  #count = 0;
  take(_: Context, { repository, files }: Pick<PlanInput, "repository" | "files">) {
    const taken = [...this.leases.values()].some(
      (l) => l.live && l.repository === repository && l.files.some((f) => files.includes(f)),
    );
    if (taken) return Promise.resolve(null);
    const leaseRef = `lease_${++this.#count}`;
    const patchDigest = sha256(`synthetic patch ${this.#count}`);
    const baseRevision = "0".repeat(40);
    this.leases.set(leaseRef, { repository, files, baseRevision, patchDigest, live: true });
    return Promise.resolve({ leaseRef });
  }
  release(_: Context, leaseRef: string): Promise<void> {
    const lease = this.leases.get(leaseRef);
    if (lease) lease.live = false;
    return Promise.resolve();
  }
  read(_: Context, leaseRef: string): Promise<Patch | null> {
    const lease = this.leases.get(leaseRef);
    if (!lease?.live) return Promise.resolve(null);
    const { live: _live, ...patch } = lease;
    return Promise.resolve(patch);
  }
}

/** Approvals by an owner, bound to one digest and used once. */
export class MemoryApprovals implements ApprovalGate {
  readonly #given = new Map<string, { by: string; binding: string; used: boolean }>();
  readonly revoked = new Set<string>();
  readonly expiry = new Map<string, string>();

  /** What an owner does outside the agent's reach. */
  give(by: string, binding: ApprovalBinding): string {
    const approvalRef = `apr_synthetic_${this.#given.size + 1}`;
    this.#given.set(approvalRef, { by, binding: JSON.stringify(binding), used: false });
    this.expiry.set(approvalRef, binding.expiresAt);
    return approvalRef;
  }
  #answer(allowed: boolean, reason: string) {
    const revisions = { policyRevision: "policy-1", grantRevision: "grant-1" };
    return Promise.resolve({ allowed, reason, ...revisions });
  }
  consume(_: Context, { approvalRef, binding }: ApprovalUse) {
    const given = this.#given.get(approvalRef);
    const fits =
      given !== undefined &&
      !given.used &&
      !this.revoked.has(approvalRef) &&
      given.by !== binding.requestedBy &&
      given.binding === JSON.stringify(binding);
    if (fits) given.used = true;
    return this.#answer(fits, fits ? "approved" : "not_approved");
  }
  confirm(_: Context, { approvalRef }: ApprovalUse) {
    const allowed = this.#given.get(approvalRef)?.used === true && !this.revoked.has(approvalRef);
    return this.#answer(allowed, allowed ? "in_force" : "revoked");
  }
}

/** A preview environment that is only a set of applied steps. */
export class PreviewSimulation implements SimulatedExecutor {
  readonly synthetic = true;
  readonly applied: string[] = [];
  readonly ran: string[] = [];
  /** What a step does instead of working, by operation. */
  readonly faults = new Map<string, StepResult | "lost" | "hang">();
  /** What a check says instead of `passed`, by name and moment. */
  readonly checks = new Map<string, Check["status"]>();
  before: (step: Step) => void = () => undefined;

  run({ operationId, target }: Step, _: string, signal: AbortSignal): Promise<StepResult> {
    this.before({ operationId, target });
    this.ran.push(operationId);
    const fault = this.faults.get(operationId);
    if (fault === "failed") return Promise.resolve(fault);
    if (fault === "hang")
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    if (fault !== "unknown") this.applied.push(operationId);
    return fault === "lost" ? Promise.reject(new Error("lost")) : Promise.resolve(fault ?? "done");
  }
  look({ operationId }: Step): Promise<"applied" | "not_applied" | "unknown"> {
    if (this.faults.get(operationId) === "unknown") return Promise.resolve("unknown");
    return Promise.resolve(this.applied.includes(operationId) ? "applied" : "not_applied");
  }
  check(names: readonly string[], after: "steps" | "recovery"): Promise<readonly Check[]> {
    return Promise.resolve(
      names.map((name) => ({ name, status: this.checks.get(`${after}:${name}`) ?? "passed" })),
    );
  }
}

export const RESOURCE: ResourceRef = {
  ...{ kind: "worker", alias: "api", scopeAlias: "main", environment: "preview" },
};
const at = (ms: number) => new Date(ms).toISOString();

export function syntheticIncident(now: number, fields: Partial<IncidentInput> = {}): IncidentInput {
  const evidence = ["error-rate", "deployments"].map((name) => ({
    digest: sha256(`synthetic receipt ${name}`),
    ...{ observedAt: at(now - 60_000), expiresAt: at(now + 3_600_000) },
  }));
  return {
    fingerprint: sha256("synthetic incident"),
    ...{ kind: "error_rate", severity: "high", resource: RESOURCE, evidence, existingIssue: null },
    ...fields,
  };
}

export const syntheticDiagnosis = (receipts: readonly Sha256[]) => ({
  hypotheses: [
    {
      ...{ id: "bad_release", statement: "The latest release raises errors." },
      ...{ supports: receipts, contradicts: [], test: "Compare the rate before the release." },
    },
    {
      ...{ id: "slow_database", statement: "The database answers too slowly." },
      ...{ supports: [], contradicts: receipts.slice(0, 1), test: "Read its latency." },
    },
  ],
  leading: "bad_release",
});

export function syntheticPlan(fields: Partial<PlanInput> = {}): PlanInput {
  const step = (operationId: string) => ({ operationId, target: RESOURCE });
  return {
    summary: "Return to the previous version in preview and correct the handler.",
    risk: "DEV_WRITE",
    cloudPlan: null,
    steps: [step("preview.version.select"), step("preview.settings.update")],
    recovery: [step("preview.version.restore"), step("preview.settings.restore")],
    ...{ requiredChecks: ["unit", "types"], postchecks: ["error_rate", "smoke"] },
    ...{ repository: "GeneratedArt/model", files: ["packages/cloudflare/src/example.ts"] },
    ...fields,
  };
}

/** A manifest of the synthetic project. */
export const OPERATIONS: Readonly<Record<string, Risk>> = {
  "preview.version.select": "DEV_WRITE",
  "preview.settings.update": "DEV_WRITE",
  "preview.version.restore": "DEV_WRITE",
  "preview.settings.restore": "DEV_WRITE",
  "worker.delete": "DESTRUCTIVE",
};

/** Principals of the synthetic project, one for each role. */
export const TEAM: Readonly<Record<string, Role>> = {
  "agent:observer": "observer",
  "agent:planner": "planner",
  "agent:executor": "executor",
  "agent:reviewer": "reviewer",
};

export function syntheticPorts(clock: Pick<Clock, "now">) {
  const log = new MemoryLog();
  const branches = new MemoryBranches();
  const approvals = new MemoryApprovals();
  const executor = new PreviewSimulation();
  const ports: WorkflowPorts = {
    ...{
      projectKey: "atlas",
      clock,
      log,
      branches,
      approvals,
      executor,
      issues: null,
      changes: null,
    },
    roleOf: ({ principalId }) =>
      Object.hasOwn(TEAM, principalId) ? (TEAM[principalId] ?? null) : null,
    allows: () => Promise.resolve(true),
    repositories: new Set(["GeneratedArt/model"]),
    riskOf: (operationId) => OPERATIONS[operationId] ?? null,
    policyRevision: () => "policy-1",
    grantRevision: () => "grant-1",
  };
  return { ports, log, branches, approvals, executor };
}
