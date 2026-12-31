import {
  type ApprovalGate,
  type ApprovalUse,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type Authorizer,
  type Clock,
  type Context,
  effectiveRisk,
  isMutation,
  type OperationDescriptor,
  refKey,
  requireContext,
  type ResourceRef,
  type Risk,
} from "../../core/contracts/index.ts";
import type { ActivityLog } from "../audit/log.ts";
import type { GrantRegistry } from "../grants/registry.ts";
import type { IdentityStore } from "../grants/store.ts";
import { type ApprovalStore, callerKey, sameBinding } from "./approvals.ts";
import {
  type AccessPolicy,
  approvalProblems,
  type Facts,
  higherRisk,
  type Manifest,
  nextStep,
  operationProblems,
  policyRevision,
  toolProblems,
} from "./rules.ts";

export interface PolicyParts {
  readonly store: IdentityStore;
  readonly grants: GrantRegistry;
  readonly approvals: ApprovalStore;
  readonly log: ActivityLog;
  readonly manifest: Manifest;
  readonly namedInBody: Facts["namedInBody"];
  readonly policy: AccessPolicy;
  /** Whether the provider is a fixture. */
  readonly synthetic: boolean;
  readonly clock: Pick<Clock, "now">;
  /**
   * Whether the plan would come out the same if it were made now, from a fresh reading of the
   * targets. The planner (#83) knows. Anything but `true`, and a throw, means no.
   */
  readonly planIsCurrent: (context: Context, planDigest: string) => Promise<boolean>;
}

/** The part of a query from the tool registry (#69) that matters here. */
export interface ToolQuestion {
  readonly context: Context;
  readonly descriptor: { readonly id: string; readonly risk: Risk };
  readonly grantRevision: string;
  readonly aliases: readonly string[];
}

/** One request that is about to be signed. */
export interface Signing {
  readonly context: Context;
  readonly descriptor: OperationDescriptor;
  /** What the request's own path names, among the things that were granted. */
  readonly targets: readonly ResourceRef[];
  /** Of the call as it was proposed. Null for a read. */
  readonly requestDigest: string | null;
}

/** Decides from what is stored now. It keeps no state of its own and trusts no caller. */
export class Policy implements Authorizer, ApprovalGate {
  readonly #p: PolicyParts;
  readonly revision: string;

  constructor(parts: PolicyParts) {
    this.#p = { ...parts, policy: structuredClone(parts.policy) };
    this.revision = policyRevision(this.#p.policy);
  }

  #facts(given: Context): Facts {
    const context = requireContext(given);
    const { grants, manifest, namedInBody, policy, synthetic, clock } = this.#p;
    return {
      context,
      held: grants.holdings(context),
      manifest,
      namedInBody,
      policy,
      synthetic,
      now: clock.now(),
    };
  }

  #decision({ held }: Facts, reasons: readonly string[]): AuthorizationDecision {
    return {
      allowed: reasons.length === 0,
      reason: reasons[0] ?? "allowed",
      policyRevision: this.revision,
      grantRevision: "reason" in held ? "none" : held.revision,
    };
  }

  /** For the `authorize` port of the tool registry. */
  authorizeTool(question: ToolQuestion): Promise<AuthorizationDecision> {
    return Promise.resolve().then(() => {
      const facts = this.#facts(question.context);
      const reasons = toolProblems(facts, question.descriptor, question.aliases);
      const decision = this.#decision(facts, reasons);
      if (decision.allowed && decision.grantRevision !== question.grantRevision) {
        return this.#decision(facts, ["grant_changed"]);
      }
      return decision;
    });
  }

  /** Decides one operation. Every reason against it is in `explain`. */
  authorize(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    return Promise.resolve().then(() =>
      this.#decision(this.#facts(request.context), this.explain(request)),
    );
  }

  /** All the reasons against, for an operator. Empty when it is allowed. */
  explain({ context, descriptor, target, approval }: AuthorizationRequest): string[] {
    const facts = this.#facts(context);
    const reasons = operationProblems(facts, descriptor, target);
    if (!isMutation(descriptor.risk)) {
      return approval === null ? reasons : [...reasons, "approval_not_expected"];
    }
    if (approval === null) return [...reasons, "approval_required"];
    const inPlan = approval.binding.steps.some(
      (step) =>
        step.operationId === descriptor.id &&
        target !== null &&
        refKey(step.target) === refKey(target),
    );
    if (!inPlan) reasons.push("not_a_step_of_the_plan");
    return [...new Set([...reasons, ...this.#standing(facts, approval)])];
  }

  /** Uses the approval up. Of all callers, in any process and after any restart, one succeeds. */
  async consume(context: Context, use: ApprovalUse): Promise<AuthorizationDecision> {
    const first = this.#facts(context);
    const early = this.#standing(first, use);
    if (early.length > 0) return this.#decision(first, early);
    let current: unknown = false;
    try {
      current = await this.#p.planIsCurrent(first.context, use.binding.planDigest);
    } catch {
      // Nobody can say, so it is not current.
    }
    return this.#p.store.transaction(() => {
      // Reading the targets took a while. Everything is asked again.
      const facts = this.#facts(context);
      const reasons = this.#standing(facts, use);
      if (current !== true) reasons.push("plan_is_stale");
      const targets = new Set(use.binding.steps.map((step) => refKey(step.target)));
      if (this.#p.log.open(facts.context.projectKey).some((c) => targets.has(c.target))) {
        reasons.push("change_unsettled");
      }
      if (reasons.length === 0 && !this.#p.approvals.consume(use.approvalRef, callerKey(context)))
        reasons.push("approval_used");
      return this.#decision(facts, reasons);
    });
  }

  confirm(context: Context, use: ApprovalUse): Promise<AuthorizationDecision> {
    return Promise.resolve().then(() => {
      const facts = this.#facts(context);
      const reasons = this.#standing(facts, use);
      if (this.#p.approvals.look(use.approvalRef).state === "open") {
        reasons.push("approval_not_used_yet");
      }
      return this.#decision(facts, reasons);
    });
  }

  /**
   * The last check, asked by the broker for each request before it signs. It does not rely on
   * anyone having called the methods above. A change needs a used approval whose next step is
   * exactly this request, and a stored intent that nobody has used. Null means yes.
   */
  signing({ context: given, descriptor, targets, requestDigest }: Signing): string | null {
    const facts = this.#facts(given);
    const { context } = facts;
    const fine = targets.filter((t) => operationProblems(facts, descriptor, t).length === 0);
    if (fine.length === 0) {
      const [target] = targets;
      const [reason] = target === undefined ? [] : operationProblems(facts, descriptor, target);
      return reason ?? "not_granted";
    }
    if (!isMutation(descriptor.risk)) return null;
    const keys = new Set(fine.map(refKey));
    let reason = "approval_required";
    // The stored intent says which approval this request is about. Without one it can only fail,
    // and the last approval says why.
    const stored = this.#p.log
      .open(context.projectKey)
      .filter((c) => c.requestId === context.requestId && keys.has(c.target))
      .map((c) => c.approvalRef);
    const refs = stored.length > 0 ? stored : this.#p.approvals.lastConsumedBy(callerKey(context));
    for (const ref of refs) {
      const found = this.#p.approvals.look(ref);
      const [problem] = approvalProblems(facts, found);
      if (problem !== undefined || found.state !== "consumed") {
        reason = problem ?? "approval_not_used_yet";
        continue;
      }
      const step = nextStep(found.approval, this.#p.log.done(ref));
      const matches =
        step?.operationId === descriptor.id &&
        keys.has(refKey(step.target)) &&
        step.requestDigest === requestDigest;
      if (!matches) {
        reason = "not_the_next_step";
        continue;
      }
      // One approval is one request per step. Whatever became of it, a second one needs another.
      if (this.#p.log.signed(ref) !== this.#p.log.done(ref)) return "step_already_sent";
      const target = refKey(step.target);
      const intent = this.#p.log
        .open(context.projectKey)
        .find((change) => change.target === target);
      if (intent === undefined) return "intent_missing";
      const own =
        intent.approvalRef === ref &&
        intent.requestId === context.requestId &&
        intent.operationId === descriptor.id;
      if (!own || !this.#p.log.sign(intent.id)) return "change_unsettled";
      return null;
    }
    return reason;
  }

  /**
   * The risk that decides which token signs: that of the plan behind the caller's stored intent,
   * and never less than that of the operation in this environment.
   */
  riskOf(given: Context, descriptor: OperationDescriptor): Risk {
    const { projectKey, requestId, environment } = requireContext(given);
    const least = effectiveRisk(descriptor.risk, environment);
    if (!isMutation(descriptor.risk)) return least;
    return this.#p.log
      .open(projectKey)
      .filter((c) => c.requestId === requestId && c.operationId === descriptor.id)
      .map((c) => this.#p.approvals.look(c.approvalRef))
      .reduce(
        (risk, a) => ("approval" in a ? higherRisk(risk, a.approval.binding.risk) : risk),
        least,
      );
  }

  /** What speaks against an approval, however it is used. */
  #standing(facts: Facts, use: ApprovalUse): string[] {
    const found = this.#p.approvals.look(use.approvalRef);
    const reasons = approvalProblems(facts, found);
    // The caller's copy of the plan has to be the one that was approved.
    if ("approval" in found && !sameBinding(found.approval.binding, use.binding)) {
      reasons.push("approval_for_another_plan");
    }
    return reasons;
  }
}
