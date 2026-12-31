import { isTimestamp } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  ENVIRONMENTS,
  ERROR_CODES,
  parseResourceRef,
  refKey,
  RESOURCE_REF_SCHEMA,
  RISKS,
  type Schema,
} from "../../core/contracts/index.ts";
import { closed, orNull } from "./build.ts";
import type { AttemptReceipt } from "./executor.ts";
import { planDigest, planRef, type ChangeIntent, type Plan } from "./model.ts";

const text = (maxLength: number): Schema => ({ type: "string", maxLength });
const matching = (pattern: string): Schema => ({ type: "string", pattern });
const list = (items: Schema): Schema => ({ type: "array", items });
const DIGEST = matching("^sha256:[0-9a-f]{64}$");
const PLAN_REF = matching("^pln_[0-9a-f]{32}$");
const PROJECT = matching("^[a-z][a-z0-9-]{0,62}$");
const TIME = matching("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$");
const KIND = matching("^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*){1,3}$");
const OPERATION = matching("^[A-Za-z][A-Za-z0-9_.-]{0,127}$");
const NAME = matching("^[A-Za-z][A-Za-z0-9_-]{0,79}$");
const RISK: Schema = { enum: [...RISKS] };
const ENVIRONMENT: Schema = { enum: [...ENVIRONMENTS] };
const RECOVERABILITY: Schema = {
  enum: ["reversible", "compensable", "inert", "forward_only", "irreversible"],
};
const EVIDENCE: Schema = { enum: ["synthetic", "observed"] };
/** Data of a change kind or of the provider's API. Their own schemas decide what is in it. */
const DATA: Schema = { type: "object", additionalProperties: true };
const ANY: Schema = {
  type: ["object", "array", "string", "number", "boolean", "null"],
  additionalProperties: true,
};

/** What a caller asks for. `desiredSpec` is checked against the schema of its change kind. */
export const INTENT_SCHEMA: Schema = closed({
  ...{ changeKind: KIND, target: RESOURCE_REF_SCHEMA, desiredSpec: DATA },
  ...{ baselineRef: orNull(DIGEST), findingRef: orNull(matching("^[A-Za-z][A-Za-z0-9_-]{2,79}$")) },
});
export const parseIntent = compileSchema<ChangeIntent>(INTENT_SCHEMA);

const CALL = {
  ...{ operationId: OPERATION, target: RESOURCE_REF_SCHEMA, params: DATA, body: DATA },
  files: list(closed({ name: text(256), contentType: text(256), digest: DIGEST })),
  ...{ observer: NAME, expected: orNull(DATA), summary: text(1000) },
};

const RECOVERY: Schema = {
  ...{ type: "object", additionalProperties: false, required: Object.keys(CALL) },
  properties: { ...CALL, risk: RISK, notes: list(text(1000)) },
};

export const PLAN_SCHEMA: Schema = closed({
  ...{ schema: { const: "CloudflarePlan" }, version: { const: 1 } },
  ...{ projectKey: PROJECT, requestedBy: text(200), requestId: text(200) },
  ...{ environment: ENVIRONMENT, intent: orNull(INTENT_SCHEMA), recovers: orNull(PLAN_REF) },
  risk: RISK,
  steps: {
    ...{ type: "array", minItems: 1, maxItems: 20 },
    items: closed({
      ...{ ...CALL, id: NAME, changeKind: KIND, risk: RISK, recoverability: RECOVERABILITY },
      recovery: orNull(RECOVERY),
      before: { oneOf: [closed({ digest: orNull(DIGEST) }), closed({ after: NAME })] },
      differences: list(closed({ path: text(1000), before: ANY, after: ANY })),
    }),
  },
  impact: closed({
    ...{ affects: list(RESOURCE_REF_SCHEMA), notes: list(text(1000)) },
    ...{ quota: orNull(text(1000)), cost: orNull(text(1000)) },
  }),
  recoveryLimits: list(text(1000)),
  ...{ policyRevision: text(200), grantRevision: text(200), manifestDigest: DIGEST },
  ...{ evidenceClass: EVIDENCE, createdAt: TIME, expiresAt: TIME, digest: DIGEST },
});

export const RECEIPT_SCHEMA: Schema = closed({
  ...{ planRef: PLAN_REF, planDigest: DIGEST, recovers: orNull(PLAN_REF) },
  ...{ projectKey: PROJECT, environment: ENVIRONMENT },
  ...{ policyRevision: text(200), grantRevision: text(200), manifestDigest: DIGEST },
  status: {
    enum: [
      ...["proposed", "validated", "approved", "executing", "verifying"],
      ...["succeeded", "failed", "unknown", "recovery_required"],
    ],
  },
  ...{ reason: orNull(text(2000)), approvalRef: orNull(text(200)) },
  steps: {
    ...{ type: "array", minItems: 1 },
    items: closed({
      ...{ id: NAME, operationId: OPERATION, target: RESOURCE_REF_SCHEMA },
      recoverability: RECOVERABILITY,
      state: { enum: ["not_started", "refused", "sent", "not_applied", "verified"] },
      ...{ beforeDigest: orNull(DIGEST), afterDigest: orNull(DIGEST) },
      errorCode: orNull({ enum: [...ERROR_CODES] }),
    }),
  },
  ...{ startedAt: orNull(TIME), updatedAt: TIME, evidenceClass: EVIDENCE },
});

const checkPlan = compileSchema<Plan>(PLAN_SCHEMA, "plan_mismatch");
const checkReceipt = compileSchema<AttemptReceipt>(RECEIPT_SCHEMA, "plan_mismatch");

const wrong = (what: string) => new ConnectorError("plan_mismatch", what);

/** Checks a plan from elsewhere: its shape, and that its digest names exactly this content. */
export function parsePlan(value: unknown): Plan {
  const plan = checkPlan(value);
  const { digest, ...content } = plan;
  if (planDigest(content) !== digest) throw wrong("the digest is of another plan");
  if ((plan.intent === null) === (plan.recovers === null)) {
    throw wrong("a plan has either an intent or a plan to undo");
  }
  if (
    !isTimestamp(plan.createdAt) ||
    !isTimestamp(plan.expiresAt) ||
    plan.createdAt >= plan.expiresAt
  )
    throw wrong("the plan has an invalid time window");
  if (plan.intent !== null && plan.intent.target.environment !== plan.environment)
    throw wrong("the intent is in another environment");
  const isIrreversible = ["inert", "forward_only", "irreversible"];
  const known = new Map<string, string>();
  for (const { id, before, observer, target, recoverability, recovery, risk } of plan.steps) {
    parseResourceRef(target);
    if (known.has(id)) throw wrong("a step identity is used twice");
    if (target.environment !== plan.environment || RISKS.indexOf(risk) > RISKS.indexOf(plan.risk))
      throw wrong("a step exceeds the plan environment or risk");
    const observed = `${observer} ${refKey(target)}`;
    if ("after" in before && known.get(before.after) !== observed)
      throw wrong("a step depends on an unrelated or later observation");
    known.set(id, observed);
    if (isIrreversible.includes(recoverability) !== (recovery === null)) {
      throw wrong("a step and its recovery do not fit together");
    }
    if (
      recovery !== null &&
      (recovery.observer !== observer || refKey(recovery.target) !== refKey(target))
    )
      throw wrong("recovery is for another observation");
  }
  return plan;
}

/** Checks a receipt from elsewhere. It proves nothing, because it is not signed. */
export function parseReceipt(value: unknown): AttemptReceipt {
  const receipt = checkReceipt(value);
  if (planRef(receipt.planDigest) !== receipt.planRef) throw wrong("the receipt names two plans");
  return receipt;
}
