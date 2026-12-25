import type { ApprovalBinding, Context } from "../../core/contracts/index.ts";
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
   * Throws if nothing was tried. Once `signal` is aborted, no further step begins. One that is
   * already being signed is followed to its end.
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
  close(context: Context, planRef: string): Promise<unknown>;
  /** Plans the way back from the state that is there now. It needs an approval of its own. */
  planRecovery(context: Context, planRef: string): Promise<StoredPlan>;
}

/** What a person approves for a plan: exactly these requests, until the plan expires. */
export const bindingOf = ({ plan }: StoredPlan): ApprovalBinding => approvalUse(plan, "").binding;

/** The planner and its executor, as the workflow uses them. */
export function plannedChanges(ports: ExecutorPorts): PlannedChanges {
  const { journal, planner } = ports;
  const executor = new PlanExecutor(ports);
  return {
    synthetic: true,
    load(context, planRef) {
      const stored = journal.load(context.projectKey, planRef);
      return stored?.plan.environment === context.environment ? stored : null;
    },
    execute: (context, use, signal) => executor.execute(context, use, signal),
    reconcile: (context, planRef) => executor.reconcile(context, planRef),
    close: (context, planRef) => executor.close(context, planRef),
    planRecovery: (context, planRef) => planner.planRecovery(context, planRef),
  };
}
