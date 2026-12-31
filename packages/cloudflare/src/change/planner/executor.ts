import { sha256, structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  placeholderOf,
  refKey,
  requestDigest,
  requireContext,
  type AliasDirectory,
  type ApprovalGate,
  type ApprovalUse,
  type AuditSink,
  type Clock,
  type Context,
  type ErrorCode,
  type MutationClient,
  type ResourceRef,
  type UploadFile,
} from "../../core/contracts/index.ts";
import type { JournalEvent, Lease, NewEvent, PlanJournal, StoredPlan } from "./journal.ts";
import {
  covers,
  isObject,
  stateDigest,
  planRef,
  type Json,
  type Observation,
  type Plan,
  type PlanStatus,
  type PlanStep,
} from "./model.ts";
import type { ChangePlanner } from "./planner.ts";

/** Reviewed bytes by digest, such as the built modules of a Worker. */
export interface Artifacts {
  get(digest: Sha256): Uint8Array;
}

export interface ExecutorPorts {
  readonly planner: ChangePlanner;
  readonly mutations: MutationClient;
  readonly approvals: ApprovalGate;
  readonly directory: AliasDirectory;
  readonly manifestDigest: Sha256;
  readonly journal: PlanJournal;
  readonly artifacts: Artifacts;
  readonly audit: AuditSink;
  readonly clock: Clock;
  readonly limits?: Partial<ExecutorLimits>;
}

export interface ExecutorLimits {
  /** How long to look for the effect of a step. */
  readonly verifyMs: number;
  readonly pollMs: number;
}

export const DEFAULT_EXECUTOR_LIMITS: ExecutorLimits = {
  verifyMs: 20_000,
  pollMs: 1000,
};

/** The lease outlives the deadline a little, so that the last result can still be stored. */
const LEASE_GRACE_MS = 30_000;

export interface StepReceipt {
  readonly id: string;
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly recoverability: PlanStep["recoverability"];
  /** `sent` means that the outcome is not known. */
  readonly state: "not_started" | "refused" | "sent" | "not_applied" | "verified";
  readonly beforeDigest: Sha256 | null;
  readonly afterDigest: Sha256 | null;
  readonly errorCode: ErrorCode | null;
}

/** What happened to a plan so far. */
export interface AttemptReceipt {
  readonly planRef: string;
  readonly planDigest: Sha256;
  readonly recovers: string | null;
  readonly projectKey: string;
  readonly environment: Plan["environment"];
  readonly policyRevision: string;
  readonly grantRevision: string;
  /** Names the operations with their permissions and the revision of the API they follow. */
  readonly manifestDigest: Sha256;
  readonly status: PlanStatus;
  readonly reason: string | null;
  readonly approvalRef: string | null;
  readonly steps: readonly StepReceipt[];
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly evidenceClass: Plan["evidenceClass"];
}

/** Ends the execution in a state that needs a person or another plan. */
class Stop extends Error {
  readonly status: "failed" | "unknown" | "recovery_required";
  readonly code: ErrorCode;
  readonly reason: string;
  constructor(status: Stop["status"], code: ErrorCode, reason: string) {
    super(reason);
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

type StepState = StepReceipt["state"];

function stepState(events: readonly JournalEvent[], id: string): StepState {
  let state: StepState = "not_started";
  for (const event of events) {
    if (!("step" in event) || event.step !== id) continue;
    if (event.kind === "intent") state = "sent";
    else if (event.kind === "result") state = event.result === "refused" ? "refused" : "sent";
    else state = event.kind;
  }
  return state;
}

export function receiptOf({ ref, plan, status, events }: StoredPlan): AttemptReceipt {
  const last = events.findLast((event) => event.kind === "status");
  const approval = events.find((event) => event.kind === "approval");
  const iso = (at: number) => new Date(at).toISOString();
  return {
    ...{ planRef: ref, planDigest: plan.digest, recovers: plan.recovers, status },
    ...{ projectKey: plan.projectKey, environment: plan.environment },
    ...{ policyRevision: plan.policyRevision, grantRevision: plan.grantRevision },
    manifestDigest: plan.manifestDigest,
    reason: last?.kind === "status" ? last.reason : null,
    approvalRef: approval?.kind === "approval" ? approval.approvalRef : null,
    steps: plan.steps.map((step) => {
      const own = events.filter((event) => "step" in event && event.step === step.id);
      const began = own.findLast((event) => event.kind === "intent");
      const result = own.findLast((event) => event.kind === "result");
      const verified = own.findLast((event) => event.kind === "verified");
      return {
        ...{ id: step.id, operationId: step.operationId, target: step.target },
        recoverability: step.recoverability,
        state: stepState(events, step.id),
        beforeDigest: began?.kind === "intent" ? began.before : null,
        afterDigest: verified?.kind === "verified" ? verified.after : null,
        errorCode: result?.kind === "result" ? result.code : null,
      };
    }),
    startedAt: approval === undefined ? null : iso(approval.at),
    updatedAt: iso(events.at(-1)?.at ?? 0),
    evidenceClass: plan.evidenceClass,
  };
}

export const approvalUse = (plan: Plan, approvalRef: string): ApprovalUse => ({
  approvalRef,
  binding: {
    ...{ planDigest: plan.digest, projectKey: plan.projectKey, requestedBy: plan.requestedBy },
    ...{ environment: plan.environment, risk: plan.risk },
    steps: plan.steps.map((step) => ({
      ...{ operationId: step.operationId, target: step.target },
      requestDigest: requestDigest(step),
    })),
    policyRevision: plan.policyRevision,
    grantRevision: plan.grantRevision,
    expiresAt: plan.expiresAt,
  },
});

const requireNotStopped = (signal: AbortSignal | undefined) => {
  if (signal?.aborted === true) throw new ConnectorError("cancelled", "stopped by the caller");
};

const denied = (reason: string) => new ConnectorError("policy_denied", reason);

/**
 * Carries out approved plans against a fixture provider. Every request is stored before it is
 * sent and is sent at most once per plan. Whatever cannot be proven afterwards is `unknown`.
 */
export class PlanExecutor {
  readonly #ports: ExecutorPorts;
  readonly #limits: ExecutorLimits;

  constructor(ports: ExecutorPorts) {
    this.#ports = ports;
    this.#limits = { ...DEFAULT_EXECUTOR_LIMITS, ...ports.limits };
  }

  /** The receipt of a plan, without asking the provider. */
  receipt(context: Context, ref: string): AttemptReceipt {
    return receiptOf(this.#owner(context, ref));
  }

  /**
   * Starts a plan, or continues one whose executor was interrupted. A plan that stopped is not
   * tried again. Throws a `ConnectorError` if nothing was tried. After that every end, good or
   * bad, is in the receipt. Once `signal` is aborted, no further change is begun. One whose
   * signing had begun is still followed to its end.
   */
  async execute(
    context: Context,
    { planRef: ref, approvalRef }: { readonly planRef: string; readonly approvalRef: string },
    signal?: AbortSignal,
  ): Promise<AttemptReceipt> {
    const { mutations, approvals, clock, journal } = this.#ports;
    const stored = this.#owner(context, ref);
    const { plan, status, events } = stored;
    if (mutations.live || plan.evidenceClass !== "synthetic") {
      throw new ConnectorError("operation_disabled", "plans run only against a fixture");
    }
    if (!["validated", "approved", "executing", "verifying"].includes(status)) {
      throw new ConnectorError("conflict", "the plan was already tried; make a new one");
    }
    const use = approvalUse(plan, approvalRef);
    const approval = events.find((event) => event.kind === "approval");
    if (approval?.kind === "approval" && approval.approvalRef !== approvalRef) {
      throw new ConnectorError("approval_invalid", "the plan was started with another approval");
    }
    this.#requireCurrent(plan);

    const lease = this.#acquire(context, stored);
    try {
      this.#requireOpen(context, plan);
      if (approval === undefined) {
        // Everything that can be checked for free comes before the approval is used up.
        await this.#ports.planner.requireUnchanged(context, plan);
        requireNotStopped(signal);
        this.#requireAllowed(plan, await this.#ask(() => approvals.consume(context, use)));
        journal.append(lease, clock.now(), { kind: "approval", approvalRef });
        journal.append(lease, clock.now(), { kind: "status", status: "approved", reason: null });
      }
    } catch (error) {
      journal.release(lease, plan.recovers === null ? null : this.#open(context, plan.recovers));
      throw error;
    }
    return this.#carryOn(context, lease, async () => {
      for (const step of plan.steps) await this.#step(context, lease, plan, step, use, signal);
    });
  }

  /**
   * Ends a plan of which no step was begun, so that nobody can start it any more. Throws
   * `conflict` if somebody is running it, even if only its first reads, or if it has begun.
   * Whoever may plan the change may close it.
   */
  async close(context: Context, ref: string): Promise<AttemptReceipt> {
    const { journal, clock, planner } = this.#ports;
    const stored = this.#owner(context, ref);
    for (const { target } of stored.plan.steps) await planner.authorize(context, target);
    if (stored.status === "failed") return receiptOf(stored);
    if (!["validated", "approved"].includes(stored.status)) {
      throw new ConnectorError("conflict", "the plan has begun; reconcile or undo it");
    }
    // It needs no resource, so another plan that holds one is not in the way.
    const until = Date.parse(context.deadline) + LEASE_GRACE_MS;
    const lease = journal.acquire(stored, [], clock.now(), until);
    const { recovers } = stored.plan;
    const returnTo = recovers === null ? null : this.#open(context, recovers);
    journal.finish(lease, clock.now(), "failed", "cancelled: closed before it began", returnTo);
    return receiptOf(this.#load(context, ref));
  }

  /**
   * Finds out what became of a plan that was interrupted or stopped as `unknown`. It only
   * reads. If nothing is in doubt any more, the plan ends or asks for recovery. One that asks
   * for recovery ends if somebody already brought everything back.
   */
  async reconcile(context: Context, ref: string): Promise<AttemptReceipt> {
    const stored = this.#owner(context, ref);
    if (stored.status === "recovery_required") return this.#clear(context, stored);
    if (!["executing", "verifying", "unknown", "approved"].includes(stored.status)) {
      return receiptOf(stored);
    }
    const lease = this.#acquire(context, stored);
    return this.#carryOn(context, lease, async () => {
      const { plan } = stored;
      for (const step of plan.steps) {
        if (stepState(stored.events, step.id) === "sent") {
          await this.#settle(context, lease, plan, step);
        }
      }
      const { events } = this.#load(context, ref);
      for (const step of plan.steps) this.#requireHealthy(plan, step, events);
      const isDone = plan.steps.every((step) => stepState(events, step.id) === "verified");
      if (!isDone) throw this.#stop(plan, events, "cancelled", "interrupted before the last step");
    });
  }

  /** Frees a stopped plan if every state it changed is the one from before it. */
  async #clear(context: Context, stored: StoredPlan): Promise<AttemptReceipt> {
    const { journal, clock } = this.#ports;
    const { plan, events, ref } = stored;
    // An attempt to undo another plan ends with that plan.
    if (plan.recovers !== null) return receiptOf(stored);
    // Held while looking, so that no attempt to undo the plan starts or ends in between.
    const lease = this.#acquire(context, stored);
    let isSettled = false;
    try {
      if (await this.#isGone(context, plan, events)) {
        // It throws if the lease ran out while looking. Then the plan still needs its resources.
        journal.settle(ref, null, clock.now(), lease);
        isSettled = true;
      }
    } finally {
      journal.release(lease, isSettled ? null : ref);
    }
    return receiptOf(this.#load(context, ref));
  }

  /** Whether everything a plan changed is as it was before. */
  async #isGone(context: Context, plan: Plan, events: readonly JournalEvent[]): Promise<boolean> {
    const seen = new Set<string>();
    for (const step of plan.steps) {
      const at = `${step.observer} ${refKey(step.target)}`;
      // Of several steps on one thing, the first one knows what was there before all of them.
      if (step.recoverability === "inert" || seen.has(at)) continue;
      if (stepState(events, step.id) !== "verified") continue;
      seen.add(at);
      const began = events.findLast((e) => e.kind === "intent" && e.step === step.id);
      if (began?.kind !== "intent") throw new Error("the step was not started");
      const { state } = await this.#look(context, step);
      if (stateDigest(state) !== began.before) return false;
    }
    return true;
  }

  #load(context: Context, ref: string): StoredPlan {
    requireContext(context);
    const stored = this.#ports.journal.load(context.projectKey, ref);
    if (stored === null || stored.plan.environment !== context.environment) {
      throw denied("no such plan");
    }
    return stored;
  }

  #owner(context: Context, ref: string): StoredPlan {
    const stored = this.#load(context, ref);
    if (stored.plan.requestedBy !== context.principalId) throw denied("no such plan");
    return stored;
  }

  #requireCurrent(plan: Plan): void {
    if (this.#ports.clock.now() >= Date.parse(plan.expiresAt)) {
      throw new ConnectorError("approval_invalid", "the plan expired");
    }
    if (plan.manifestDigest !== this.#ports.manifestDigest) {
      throw new ConnectorError("plan_mismatch", "the operations changed since the plan");
    }
  }

  async #ask(question: () => ReturnType<ApprovalGate["confirm"]>) {
    try {
      return await question();
    } catch {
      throw new ConnectorError("approval_invalid", "the approval could not be checked");
    }
  }

  #requireAllowed(plan: Plan, decision: Awaited<ReturnType<ApprovalGate["confirm"]>>): void {
    if (
      (decision.allowed as unknown) !== true ||
      decision.policyRevision !== plan.policyRevision ||
      decision.grantRevision !== plan.grantRevision
    ) {
      throw new ConnectorError("approval_invalid", "the approval is not in force for this plan");
    }
  }

  /** Undoing a plan that has ended would undo whatever came after it. */
  #requireOpen(context: Context, { recovers }: Plan): void {
    if (recovers === null) return;
    if (!["succeeded", "recovery_required"].includes(this.#load(context, recovers).status)) {
      throw new ConnectorError("conflict", "the plan it was to undo has already ended");
    }
  }

  /** The stopped plan, if it still waits for recovery and should keep its locks. */
  #open(context: Context, ref: string): string | null {
    return this.#load(context, ref).status === "recovery_required" ? ref : null;
  }

  #acquire(context: Context, stored: StoredPlan): Lease {
    const { plan } = stored;
    const resources = plan.steps.map((step) => `${plan.projectKey}/${refKey(step.target)}`);
    const until = Date.parse(context.deadline) + LEASE_GRACE_MS;
    return this.#ports.journal.acquire(
      stored,
      [...new Set(resources)].sort(),
      this.#ports.clock.now(),
      until,
      plan.recovers,
    );
  }

  async #carryOn(
    context: Context,
    lease: Lease,
    work: () => Promise<void>,
  ): Promise<AttemptReceipt> {
    const { journal, clock } = this.#ports;
    const { plan } = this.#load(context, lease.ref);
    let status: PlanStatus = "succeeded";
    let reason: string | null = null;
    try {
      await work();
    } catch (error) {
      const { events } = this.#load(context, lease.ref);
      const known = error instanceof ConnectorError ? error : null;
      const stop =
        error instanceof Stop
          ? error
          : this.#stop(plan, events, known?.code ?? "internal_error", known?.reason ?? "fault");
      ({ status } = stop);
      reason = `${stop.code}: ${stop.reason}`;
    }
    if (status === "succeeded" && plan.recovers !== null) {
      const { events } = this.#load(context, lease.ref);
      const problems = events.flatMap((e) =>
        e.kind === "verified" && e.problem !== null ? [`step ${e.step}: ${e.problem}`] : [],
      );
      if (problems.length > 0) reason = `restored, but not healthy: ${problems.join("; ")}`;
    }
    const original = plan.recovers === null ? null : this.#open(context, plan.recovers);
    const returnTo = status === "succeeded" || status === "unknown" ? null : original;
    journal.finish(lease, clock.now(), status, reason, returnTo);
    return receiptOf(this.#load(context, lease.ref));
  }

  /** How a plan ends when no further step is taken. */
  #stop(plan: Plan, events: readonly JournalEvent[], code: ErrorCode, reason: string): Stop {
    const states = plan.steps.map((step) => stepState(events, step.id));
    if (states.includes("sent")) return new Stop("unknown", code, reason);
    const isInPlace = plan.steps.some(
      ({ recoverability }, i) => states[i] === "verified" && recoverability !== "inert",
    );
    return new Stop(isInPlace ? "recovery_required" : "failed", code, reason);
  }

  #append(lease: Lease, event: NewEvent): void {
    this.#ports.journal.append(lease, this.#ports.clock.now(), event);
  }

  async #look(context: Context, step: PlanStep) {
    const { planner } = this.#ports;
    const reader = planner.reader(context, planner.kind(step.changeKind));
    const observation: Observation = await reader.look(step.observer, step.target);
    if (reader.observed)
      throw new ConnectorError("operation_disabled", "verification requires fixture evidence");
    return { ...observation, ...reader.receiptOrigin() };
  }

  async #step(
    context: Context,
    lease: Lease,
    plan: Plan,
    step: PlanStep,
    use: ApprovalUse,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { events } = this.#load(context, lease.ref);
    const state = stepState(events, step.id);
    if (state === "verified") {
      this.#requireHealthy(plan, step, events);
      return;
    }
    if (state === "sent") {
      // An earlier executor was interrupted here. Read, and never send again.
      await this.#settle(context, lease, plan, step);
      return;
    }
    if (state !== "not_started") {
      throw this.#stop(plan, events, "conflict", `step ${step.id} was already tried`);
    }

    this.#requireCurrent(plan);
    let before: Sha256 | null;
    if ("digest" in step.before) before = step.before.digest;
    else {
      const { after } = step.before;
      const earlier = events.findLast((e) => e.kind === "verified" && e.step === after);
      if (earlier?.kind !== "verified") throw new Error("the earlier step was not verified");
      before = earlier.after;
    }
    await this.#ports.planner.requireBefore(context, plan, step, before);
    const call = await this.#fill(context, step);
    const confirmed = await this.#ask(() => this.#ports.approvals.confirm(context, use));
    this.#requireAllowed(plan, confirmed);
    this.#requireCurrent(plan);
    requireNotStopped(signal);

    this.#append(lease, { kind: "status", status: "executing", reason: null });
    const { operationVersion } = this.#ports.planner.originOf(step.operationId);
    this.#append(lease, { kind: "intent", step: step.id, before, operationVersion });
    const change = { ...call, approval: use, beforeDigest: before };
    const outcome = await this.#ports.mutations.mutate(context, change, signal);
    const code = outcome.error?.code ?? null;
    const isOpen = outcome.status === "unknown" || outcome.status === "partial";
    const result = outcome.status === "ok" ? "accepted" : isOpen ? "uncertain" : "refused";
    this.#append(lease, { kind: "result", step: step.id, result, code });
    if (result === "refused") {
      const { events: all } = this.#load(context, lease.ref);
      throw this.#stop(plan, all, code ?? "internal_error", `step ${step.id} was refused`);
    }
    await this.#settle(context, lease, plan, step);
  }

  /**
   * Stops after a step whose effect is there but was found wanting. A recovery goes on: stopping
   * halfway back helps nobody, and what was there before may have been no healthier.
   */
  #requireHealthy(plan: Plan, { id }: PlanStep, events: readonly JournalEvent[]): void {
    if (plan.recovers !== null) return;
    const seen = events.findLast((event) => event.kind === "verified" && event.step === id);
    if (seen?.kind !== "verified" || seen.problem === null) return;
    throw this.#stop(plan, events, "recovery_required", `step ${id}: ${seen.problem}`);
  }

  /** Reads until the effect of a step that was sent is visible, or certainly not coming. */
  async #settle(context: Context, lease: Lease, plan: Plan, step: PlanStep): Promise<void> {
    const { clock } = this.#ports;
    const { events, status } = this.#load(context, lease.ref);
    const began = events.findLast((e) => e.kind === "intent" && e.step === step.id);
    if (began?.kind !== "intent") throw new Error("the step was not started");
    if (status !== "unknown")
      this.#append(lease, { kind: "status", status: "verifying", reason: null });
    if (await this.#isUnsent(context, plan, step, events, began.before)) {
      // Whatever the target looks like now, it was not this plan.
      this.#append(lease, { kind: "not_applied", step: step.id });
      const { events: all } = this.#load(context, lease.ref);
      throw this.#stop(plan, all, "cancelled", `step ${step.id} was never sent`);
    }
    const started = clock.now();
    const original = plan.recovers === null ? null : this.#load(context, plan.recovers);
    const originalStep = original?.plan.steps.find(({ id }) => step.id === `undo_${id}`);
    const restore =
      originalStep?.recoverability === "reversible"
        ? original?.events.findLast(
            (event) => event.kind === "intent" && event.step === originalStep.id,
          )
        : undefined;
    if (originalStep?.recoverability === "reversible" && restore?.kind !== "intent")
      throw new Stop("unknown", "plan_mismatch", "the original rollback baseline is unavailable");
    for (;;) {
      const observed = await this.#look(context, step).catch((error: unknown) => {
        const code = error instanceof ConnectorError ? error.code : "internal_error";
        throw new Stop("unknown", code, `step ${step.id}: its effect could not be read`);
      });
      const { state, problem = null, readManifest, reads } = observed;
      const after = stateDigest(state);
      if (
        covers(state, step.expected) &&
        (restore?.kind !== "intent" || after === restore.before)
      ) {
        await this.#reconciled(context, plan, step, began.before, after);
        this.#append(lease, {
          kind: "verified",
          step: step.id,
          after,
          problem,
          readManifest,
          reads,
        });
        this.#requireHealthy(plan, step, this.#load(context, lease.ref).events);
        return;
      }
      const { verifyMs, pollMs } = this.#limits;
      const end = Math.min(started + verifyMs, Date.parse(context.deadline) - 1);
      if (clock.now() + pollMs > end) break;
      await new Promise<void>((resolve) => clock.after(pollMs, resolve));
    }
    throw new Stop(
      "unknown",
      "mutation_uncertain",
      `step ${step.id}: manual reconciliation required`,
    );
  }

  /**
   * Whether the sender stopped between its record and the request. Only the log knows, and it
   * must refuse the sender from then on. That its deadline ended before its lease is not enough,
   * because its clock could be slow.
   */
  async #isUnsent(
    context: Context,
    { digest: planDigest }: Plan,
    { id, operationId, target }: PlanStep,
    events: readonly JournalEvent[],
    beforeDigest: Sha256 | null,
  ): Promise<boolean> {
    const approval = events.find((event) => event.kind === "approval");
    const isAnswered = events.some((event) => event.kind === "result" && event.step === id);
    if (isAnswered || approval?.kind !== "approval") return false;
    const { approvalRef } = approval;
    const change = { context, approvalRef, planDigest, operationId, target, beforeDigest };
    const { audit, clock } = this.#ports;
    let cancel = (): void => undefined;
    const tooLate = new Promise<false>((resolve) => {
      const left = Date.parse(context.deadline) - clock.now();
      cancel = clock.after(Math.max(0, left), () => {
        resolve(false);
      });
    });
    try {
      return ((await Promise.race([audit.closeUnsent?.(change), tooLate])) as unknown) === true;
    } catch {
      // It cannot tell, so the provider is read as if the request had left.
      return false;
    } finally {
      cancel();
    }
  }

  /** Tells the activity log what reading back showed. Without that the step stays in doubt. */
  async #reconciled(
    context: Context,
    plan: Plan,
    step: PlanStep,
    beforeDigest: Sha256 | null,
    afterDigest: Sha256 | null,
  ): Promise<void> {
    const at = new Date(this.#ports.clock.now()).toISOString();
    const { events } = this.#load(context, planRef(plan.digest));
    const approval = events.find((event) => event.kind === "approval");
    const { operationId, target, params, body, files } = step;
    try {
      await this.#ports.audit.append({
        ...{
          kind: "reconciliation",
          projectKey: plan.projectKey,
          principalId: context.principalId,
        },
        ...{ environment: plan.environment, requestId: context.requestId, operationId, target },
        ...this.#ports.planner.originOf(operationId),
        argumentDigest: structuredDigest("cloudflare-step/v1", { params, body, files }),
        ...{ policyRevision: plan.policyRevision, grantRevision: plan.grantRevision },
        planDigest: plan.digest,
        approvalRef: approval?.kind === "approval" ? approval.approvalRef : null,
        ...{ attempt: 1, status: "ok", errorCode: null },
        ...{ providerRequestId: null, beforeDigest, afterDigest, startedAt: at, finishedAt: at },
        evidenceClass: plan.evidenceClass,
      });
    } catch {
      throw new Stop("unknown", "audit_unavailable", `step ${step.id}: not recorded`);
    }
  }

  /** Puts provider values and artifact bytes into a call. */
  async #fill(context: Context, { changeKind, ...step }: PlanStep) {
    const { planner, directory, artifacts } = this.#ports;
    const reader = planner.reader(context, planner.kind(changeKind));
    const fill = async (value: Json): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all((value as readonly Json[]).map(fill));
      const placeholder = placeholderOf(value);
      if (placeholder?.kind === "id") {
        const id = directory.resolve(context, placeholder.of)?.pathIds[placeholder.name];
        if (id === undefined) throw denied("a resource in the plan is not granted");
        return id;
      }
      if (placeholder?.kind === "see") {
        const { observer, output, of } = placeholder;
        const { outputs = {} } = await reader.look(observer, of);
        const found = Object.hasOwn(outputs, output) ? outputs[output] : undefined;
        if (found === undefined) {
          throw new ConnectorError("stale_state", `step ${step.id}: a value it needs is gone`);
        }
        return found;
      }
      if (!isObject(value)) return value;
      const entries = Object.entries(value).map(async ([key, one]) => [key, await fill(one)]);
      return Object.fromEntries((await Promise.all(entries)) as [string, unknown][]);
    };
    const files: UploadFile[] = step.files.map(({ name, contentType, digest }) => {
      const bytes = artifacts.get(digest);
      if (sha256(bytes) !== digest) {
        throw new ConnectorError("plan_mismatch", "an artifact is not the planned one");
      }
      return { name, contentType, bytes };
    });
    const { operationId, target, params, body } = step;
    return {
      ...{ operationId, target, files },
      proposed: { operationId, target, params, body, files: step.files },
      params: (await fill(params)) as Record<string, unknown>,
      body: (await fill(body)) as Record<string, unknown>,
    };
  }
}
