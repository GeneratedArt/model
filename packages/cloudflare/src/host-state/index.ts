import { type Sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  refKey,
  requireContext,
  type Clock,
  type Context,
} from "../core/contracts/index.ts";
import { type ChangePlanner, type PlanJournal, type PlanStatus } from "../change/planner/index.ts";

export interface PlanStatusView {
  readonly ref: string;
  readonly state: PlanStatus | "expired";
  readonly revision: number;
  readonly expiresAt: string;
  readonly plannedManifest: Sha256;
  readonly currentManifest: Sha256;
  readonly needsReconciliation: boolean;
  readonly reads: readonly {
    readonly manifest: Sha256;
    readonly operations: readonly {
      readonly operationId: string;
      readonly operationVersion: number;
    }[];
  }[];
  readonly evidenceClass: "synthetic" | "observed";
}

/** A narrow status port for a trusted host. It cannot consume approval or run any operation. */
export async function planStatus(
  ports: {
    readonly journal: PlanJournal;
    readonly clock: Pick<Clock, "now">;
    readonly planner: Pick<ChangePlanner, "authorize" | "manifestDigest">;
  },
  context: Context,
  ref: string,
): Promise<PlanStatusView> {
  requireContext(context);
  const missing = () => new ConnectorError("not_found", "no such plan");
  if (!/^pln_[0-9a-f]{32}$/.test(ref)) throw missing();
  const { journal, clock, planner } = ports;
  const get = () => {
    const stored = journal.load(context.projectKey, ref);
    if (
      stored === null ||
      stored.plan.requestedBy !== context.principalId ||
      stored.plan.environment !== context.environment
    )
      throw missing();
    return stored;
  };
  const { plan } = get();
  const targets = new Map(
    [...plan.impact.affects, ...plan.steps.map(({ target }) => target)].map((target) => [
      refKey(target),
      target,
    ]),
  );
  let policyRevision: string | null = null;
  let grantRevision: string | null = null;
  for (const target of targets.values()) {
    const decision = await planner.authorize(context, target);
    policyRevision ??= decision.policyRevision;
    grantRevision ??= decision.grantRevision;
    if (
      (decision.allowed as unknown) !== true ||
      decision.policyRevision !== policyRevision ||
      decision.grantRevision !== grantRevision
    )
      throw new ConnectorError("policy_denied", "authorization changed while reading the plan");
  }
  const { status, revision, events } = get();
  const isDraft = status === "proposed" || status === "validated";
  const attempted = events.some(({ kind }) => kind === "intent" || kind === "approval");
  const state =
    isDraft && !attempted && clock.now() >= Date.parse(plan.expiresAt) ? "expired" : status;
  return {
    ref,
    state,
    revision,
    expiresAt: plan.expiresAt,
    plannedManifest: plan.manifestDigest,
    currentManifest: planner.manifestDigest,
    needsReconciliation: ["executing", "verifying", "unknown", "recovery_required"].includes(state),
    reads: events.flatMap((event) =>
      event.kind === "verified" && event.readManifest !== undefined && event.reads !== undefined
        ? [{ manifest: event.readManifest, operations: event.reads }]
        : [],
    ),
    evidenceClass: plan.evidenceClass,
  };
}
