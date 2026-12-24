import { classificationRank } from "@generatedart/contracts";
import type { Rejection } from "./errors.ts";
import type {
  GatewayRequest,
  ModelAdapter,
  ModelDescriptor,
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

/** Why a model may not serve a request, or null if it may. Order: fact, rights, then policy. */
function ineligible(
  request: GatewayRequest,
  model: ModelDescriptor,
  adapter: ModelAdapter,
  inputs: RoutingInputs,
): string | null {
  if (!model.enabled) return "model_disabled";
  if (!model.routes.includes(request.route)) return "route_not_supported";
  if (!model.operations.includes(request.input.operation)) return "operation_not_supported";
  if (request.budget.maxOutputTokens > model.maxOutputTokens) return "output_budget_too_large";
  if (classificationRank(request.classification) > classificationRank(model.maxClassification)) {
    return "classification_too_high";
  }
  if (model.rights.status !== "verified") return "rights_not_verified";
  if (model.rights.expiresAt !== null && model.rights.expiresAt <= inputs.today) {
    return "rights_expired";
  }
  if (!model.rights.permittedPurposes.includes(request.purpose)) return "purpose_not_permitted";
  if (adapter.hosting === "hosted") {
    if (!inputs.hostedEnabled) return "hosted_disabled";
    if (request.classification !== "public") return "hosted_requires_public";
  }
  return null;
}

/** Applies the explicit route list. There is no implicit candidate and no default model. */
export function selectCandidates(
  request: GatewayRequest,
  inputs: RoutingInputs,
): { candidates: Candidate[]; rejections: Rejection[]; policyDenied: boolean } {
  const candidates: Candidate[] = [];
  const rejections: Rejection[] = [];
  let policyDenied = false;
  for (const modelId of inputs.routes.get(request.route)?.models ?? []) {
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
      operation: adapter.hosting === "hosted" ? "model.invoke_hosted" : "model.invoke",
      resource: `model:${modelId}`,
      project: request.project,
      classification: request.classification,
      purpose: request.purpose,
    });
    if (decision.allow) {
      candidates.push({ model, adapter, policyVersion: decision.policyVersion });
    } else {
      policyDenied = true;
      rejections.push({ modelId, reason: decision.reason });
    }
  }
  return { candidates, rejections, policyDenied };
}
