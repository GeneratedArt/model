import { classificationRank, isTimestamp } from "@generatedart/contracts";
import { isLocal, isUsable } from "./descriptor.ts";
import type { Rejection } from "./errors.ts";
import type {
  GatewayRequest,
  ModelAdapter,
  ModelDescriptor,
  PolicyDecision,
  PolicyPort,
  RoutePolicy,
} from "./types.ts";

export interface Candidate {
  readonly model: ModelDescriptor;
  readonly adapter: ModelAdapter;
  readonly policyVersion: string;
}

export interface RoutingInputs {
  readonly routes: ReadonlyMap<string, RoutePolicy>;
  readonly models: ReadonlyMap<string, ModelDescriptor>;
  readonly adapters: ReadonlyMap<string, ModelAdapter>;
  readonly policy: PolicyPort;
  readonly hostedEnabled: boolean;
  /** Wall-clock instant used for rights expiry. */
  readonly today: string;
}

/** Only an exact `true` permits. An untyped policy could answer "false", which is truthy. */
export const permits = ({ allow }: PolicyDecision): boolean => (allow as unknown) === true;

/** Why a model may not serve a request, or null if it may. Order: fact, rights, then policy. */
function ineligible(
  request: GatewayRequest,
  model: ModelDescriptor,
  adapter: ModelAdapter,
  inputs: RoutingInputs,
): string | null {
  // Checked on every request, because a descriptor may have been changed since it was registered.
  if (!isUsable(model)) return "descriptor_invalid";
  if (!model.enabled) return "model_disabled";
  if (!model.routes.includes(request.route)) return "route_not_supported";
  if (!model.operations.includes(request.input.operation)) return "operation_not_supported";
  if (request.budget.maxOutputTokens > model.maxOutputTokens) return "output_budget_too_large";
  if (classificationRank(request.classification) > classificationRank(model.maxClassification)) {
    return "classification_too_high";
  }
  if (model.rights.status !== "verified") return "rights_not_verified";
  const { expiresAt } = model.rights;
  if (expiresAt !== null && !(isTimestamp(inputs.today) && inputs.today < expiresAt)) {
    return "rights_expired";
  }
  if (!model.rights.permittedPurposes.includes(request.purpose)) return "purpose_not_permitted";
  if (!isLocal(adapter)) {
    if (!inputs.hostedEnabled) return "hosted_disabled";
    if (request.classification !== "public") return "hosted_requires_public";
  }
  return null;
}

/**
 * Applies the explicit route list. There is no implicit candidate and no default model.
 * Without `fallback` only the first listed model counts, whatever the reason it cannot serve.
 */
export function selectCandidates(
  request: GatewayRequest,
  inputs: RoutingInputs,
): { candidates: Candidate[]; rejections: Rejection[]; policyDenied: boolean } {
  const candidates: Candidate[] = [];
  const rejections: Rejection[] = [];
  let policyDenied = false;
  const route = inputs.routes.get(request.route);
  const listed = route?.models ?? [];
  for (const modelId of route?.fallback === true ? listed : listed.slice(0, 1)) {
    const model = inputs.models.get(modelId);
    const adapter = model === undefined ? undefined : inputs.adapters.get(model.adapterId);
    if (model === undefined || adapter === undefined) {
      rejections.push({ modelId, reason: "not_registered" });
      continue;
    }
    const reason = ineligible(request, model, adapter, inputs);
    if (reason !== null) {
      rejections.push({ modelId, reason });
      continue;
    }
    const decision = inputs.policy({
      principal: request.principal,
      operation: isLocal(adapter) ? "model.invoke" : "model.invoke_hosted",
      resource: `model:${modelId}`,
      project: request.project,
      classification: request.classification,
      purpose: request.purpose,
    });
    if (permits(decision)) {
      candidates.push({ model, adapter, policyVersion: decision.policyVersion });
    } else {
      policyDenied = true;
      rejections.push({ modelId, reason: decision.reason });
    }
  }
  return { candidates, rejections, policyDenied };
}
