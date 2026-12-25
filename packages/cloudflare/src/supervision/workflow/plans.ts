import type { Sha256 } from "@generatedart/contracts";
import {
  type ApprovalBinding,
  type ApprovalGate,
  type AuthorizationDecision,
  ConnectorError,
  type Context,
} from "../../core/contracts/index.ts";
import {
  approvalUse,
  type AttemptReceipt,
  type ExecutorPorts,
  PlanExecutor,
  type StoredPlan,
} from "../../change/planner/index.ts";

/**
 * Whole plans of the change planner (#83). It runs, reads back and undoes them, and it keeps the
 * state of every request. The workflow names a plan and never sends one of its steps itself.
 */
export interface PlannedChanges {
  readonly synthetic: true;
  /** Null for a plan that is unknown or belongs to another project or environment. */
  load(context: Context, planRef: string): StoredPlan | null;
  /**
   * Throws if nothing was tried. Once `signal` is aborted, no further step begins. The one whose
   * approval was just confirmed can still go out: to break it off could leave it half known.
   */
  execute(
    context: Context,
    use: { readonly planRef: string; readonly approvalRef: string },
    signal: AbortSignal,
  ): Promise<AttemptReceipt>;
  /** Finds out what became of an interrupted plan. It only reads. */
  reconcile(context: Context, planRef: string): Promise<AttemptReceipt>;
  /**
   * Ends a plan that nobody has begun, for good, so that no process can begin it later. Throws a
   * `conflict` while somebody holds it or if it was begun after all.
   */
  close(context: Context, planRef: string): void;
  /** Plans the way back from the state that is there now. It needs an approval of its own. */
  planRecovery(context: Context, planRef: string): Promise<StoredPlan>;
}

/** What a person approves for a plan: exactly these requests, until the plan expires. */
export const bindingOf = ({ plan }: StoredPlan): ApprovalBinding => approvalUse(plan, "").binding;

const STOPPED = "the run was stopped";
const CLOSE_MS = 10_000;

/** The planner and an executor of its own, which asks for a stop right before each step. */
export function plannedChanges(ports: ExecutorPorts): PlannedChanges {
  const { approvals, clock, journal, planner } = ports;
  const running = new Map<Sha256, Set<AbortSignal>>();
  const unlessStopped =
    (ask: ApprovalGate["confirm"]): ApprovalGate["confirm"] =>
    async (context, use) => {
      const isStopped = () =>
        [...(running.get(use.binding.planDigest) ?? [])].some(({ aborted }) => aborted);
      const no: AuthorizationDecision = {
        ...{ allowed: false, reason: STOPPED },
        ...{
          policyRevision: use.binding.policyRevision,
          grantRevision: use.binding.grantRevision,
        },
      };
      if (isStopped()) return no;
      const decision = await ask(context, use);
      return isStopped() ? no : decision;
    };
  const executor = new PlanExecutor({
    ...ports,
    approvals: {
      consume: unlessStopped((context, use) => approvals.consume(context, use)),
      confirm: unlessStopped((context, use) => approvals.confirm(context, use)),
    },
  });
  const load = (context: Context, planRef: string): StoredPlan | null => {
    const stored = journal.load(context.projectKey, planRef);
    return stored?.plan.environment === context.environment ? stored : null;
  };
  return {
    synthetic: true,
    load,
    async execute(context, use, signal) {
      const digest = load(context, use.planRef)?.plan.digest;
      if (digest === undefined) return executor.execute(context, use);
      // Any of several callers can stop the plan. Only one of them gets it from the planner.
      const signals = running.get(digest) ?? new Set();
      running.set(digest, signals.add(signal));
      try {
        return await executor.execute(context, use);
      } finally {
        signals.delete(signal);
        if (signals.size === 0) running.delete(digest);
      }
    },
    reconcile: (context, planRef) => executor.reconcile(context, planRef),
    close(context, planRef) {
      const stored = load(context, planRef);
      if (stored?.status !== "validated")
        throw new ConnectorError("conflict", "the plan is not waiting to begin");
      const { recovers } = stored.plan;
      // Whoever wants to begin it needs the same lease, or sees that the plan has ended.
      const lease = journal.acquire(stored, [], clock.now(), clock.now() + CLOSE_MS, recovers);
      const isOpen = recovers !== null && load(context, recovers)?.status === "recovery_required";
      const returnTo = isOpen ? recovers : null;
      journal.finish(lease, clock.now(), "failed", "closed before it began", returnTo);
    },
    planRecovery: (context, planRef) => planner.planRecovery(context, planRef),
  };
}
