import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type ApprovalClass,
  approvalFor,
  APPROVAL_CLASSES,
  type Context,
  effectiveRisk,
  isMutation,
  type OperationDescriptor,
  parseDescriptor,
  refKey,
  type ResourceRef,
  type Risk,
  RISKS,
} from "../../core/contracts/index.ts";
import { fits, type Holdings } from "../grants/registry.ts";
import type { Role } from "../grants/schema.ts";
import { type Approval, type ApprovalState, callerKey } from "./approvals.ts";

/** Separate from grants: a grant cannot allow what the policy forbids, and the other way round. */
export interface AccessPolicy {
  readonly schema: "access-policy/1";
  /** `fixtures` refuses a provider that is not synthetic. There is no other phase yet. */
  readonly phase: "fixtures";
  readonly allow: Readonly<Record<Risk, readonly Role[]>>;
  readonly maxApprovalSeconds: number;
}

export const FIXTURE_POLICY: AccessPolicy = {
  schema: "access-policy/1",
  phase: "fixtures",
  allow: {
    READ: ["session", "operator", "reviewer"],
    PLAN: ["session", "operator", "reviewer"],
    DEV_WRITE: ["session", "operator"],
    HIGH: ["operator"],
    DESTRUCTIVE: ["operator"],
  },
  maxApprovalSeconds: 3600,
};

export const policyRevision = (policy: AccessPolicy): Sha256 =>
  structuredDigest("cloudflare-access-policy/v1", policy);

/** The reviewed descriptor of an operation, from the manifest (#73). */
export type Manifest = (operationId: string) => OperationDescriptor | undefined;

/** Everything a decision depends on. The rules read nothing else. */
export interface Facts {
  readonly context: Context;
  readonly held: Holdings | { readonly reason: string };
  readonly manifest: Manifest;
  /** IDs that an operation names in its body, such as the Worker of a telemetry query. */
  readonly namedInBody: (operationId: string) => readonly string[];
  readonly policy: AccessPolicy;
  readonly synthetic: boolean;
  /** Milliseconds since 1970. */
  readonly now: number;
}

/** Outside development every change needs the owner. */
export function requiredApproval(risk: Risk, environment: Context["environment"]): ApprovalClass {
  const usual = approvalFor(risk);
  return usual === "operator" && environment !== "development" ? "owner" : usual;
}

type Rules = (when: (bad: boolean, rule: string) => void) => void;
/** Every rule that says no, in the order they were asked. */
function against(rules: Rules): string[] {
  const no = new Set<string>();
  rules((bad, rule) => {
    if (bad) no.add(rule);
  });
  return [...no];
}

/** What holds for any use, whatever is asked. */
function standing({ context, held, policy, synthetic, now }: Facts): string[] {
  if ("reason" in held) return [held.reason];
  return against((when) => {
    when(!(now < Date.parse(context.deadline)), "deadline_passed");
    // An unknown phase means no.
    when((policy.phase as string) !== "fixtures", "unknown_phase");
    when(!synthetic, "live_not_enabled");
  });
}

/** The higher of two risks. */
export const higherRisk = (a: Risk, b: Risk): Risk =>
  RISKS.indexOf(a) >= RISKS.indexOf(b) ? a : b;

const allows = (policy: AccessPolicy, risk: Risk, role: Role) =>
  Object.hasOwn(policy.allow, risk) && policy.allow[risk].includes(role);

/** Whether a tool may be used. What it then asks of the provider is decided separately. */
export function toolProblems(
  facts: Facts,
  tool: { readonly id: string; readonly risk: Risk },
  aliases: readonly string[],
): string[] {
  const { held, policy } = facts;
  if ("reason" in held) return [held.reason];
  const known = new Set(held.items.flatMap(({ ref }) => [ref.alias, ref.scopeAlias]));
  return [
    ...standing(facts),
    ...against((when) => {
      when(!held.grant.allowedToolIds.includes(tool.id), "tool_not_granted");
      when(!allows(policy, tool.risk, held.grant.role), "role_not_allowed");
      when(
        aliases.some((a) => !known.has(a)),
        "not_granted",
      );
    }),
  ];
}

/** Whether an operation may be about this target. For a change, an approval comes on top. */
export function operationProblems(
  facts: Facts,
  given: OperationDescriptor,
  target: ResourceRef | null,
): string[] {
  const { held, policy, manifest } = facts;
  if ("reason" in held) return [held.reason];
  let descriptor: OperationDescriptor;
  try {
    descriptor = parseDescriptor(given);
  } catch {
    return ["descriptor_invalid"];
  }
  const reviewed = manifest(descriptor.id);
  if (reviewed === undefined) return ["unknown_operation"];
  // The caller hands the descriptor over, so it could understate its own risk.
  if (canonicalize(reviewed) !== canonicalize(descriptor)) return ["descriptor_differs"];
  const item = target === null ? null : held.items.find((i) => refKey(i.ref) === refKey(target));
  return [
    ...standing(facts),
    ...against((when) => {
      when(descriptor.disabledReason !== null, "operation_disabled");
      when(!held.grant.allowedOperationIds.includes(descriptor.id), "operation_not_granted");
      when(!allows(policy, descriptor.risk, held.grant.role), "role_not_allowed");
      when(target === null && descriptor.transport !== "local", "target_missing");
      when(item === undefined, "not_granted");
      if (item)
        when(!fits(descriptor, item, facts.namedInBody(descriptor.id)), "target_does_not_fit");
    }),
  ];
}

/** Whether an approval stands for this caller, now, for the whole plan. */
export function approvalProblems(facts: Facts, found: ApprovalState): string[] {
  const { context, held, manifest, policy, now } = facts;
  if ("reason" in held) return [held.reason];
  if (found.state !== "open" && found.state !== "consumed") return [`approval_${found.state}`];
  const { approval, approverId, classes } = found;
  const { binding, approvedAt } = approval;
  const age = now - Date.parse(approvedAt);
  const risks = binding.steps.map((step) => {
    const risk = manifest(step.operationId)?.risk;
    return risk && effectiveRisk(risk, binding.environment);
  });
  const level = (risk: Risk | undefined) => (risk === undefined ? Infinity : RISKS.indexOf(risk));
  const strength = Math.max(0, ...classes.map((c) => APPROVAL_CLASSES.indexOf(c)));
  const needed = requiredApproval(binding.risk, binding.environment);
  return against((when) => {
    when(
      binding.projectKey !== context.projectKey ||
        binding.environment !== context.environment ||
        binding.requestedBy !== context.principalId,
      "approval_for_another_caller",
    );
    when(approverId === context.principalId, "approver_is_requester");
    when(binding.policyRevision !== policyRevision(policy), "approval_for_another_policy");
    when(binding.grantRevision !== held.revision, "approval_for_another_grant");
    when(!(age >= 0) || now >= Date.parse(binding.expiresAt), "approval_expired");
    when(age > policy.maxApprovalSeconds * 1000, "approval_expired");
    when(
      risks.some((risk) => level(risk) > level(binding.risk)),
      "risk_understated",
    );
    when(!isMutation(binding.risk), "approval_not_expected");
    // A plan can carry more risk than each of its operations. Who may run it follows the plan.
    when(!allows(policy, binding.risk, held.grant.role), "role_not_allowed");
    when(APPROVAL_CLASSES.indexOf(needed) > strength, "approval_class_too_low");
    when(found.state === "consumed" && found.by !== callerKey(context), "approval_used");
    const steps = binding.steps.flatMap(({ operationId, target }) => {
      const descriptor = manifest(operationId);
      return descriptor === undefined
        ? ["unknown_operation"]
        : operationProblems(facts, descriptor, target);
    });
    for (const rule of steps) when(true, rule);
  });
}

/** The step whose turn it is. A plan is carried out in order, and each step once. */
export const nextStep = ({ binding }: Approval, done: number) => binding.steps[done] ?? null;
