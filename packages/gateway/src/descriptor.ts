import { CLASSIFICATIONS } from "@generatedart/contracts";
import { isCount } from "./request.ts";
import {
  type ModelAdapter,
  type ModelDescriptor,
  type ModelRights,
  type Operation,
  ROUTE_OPERATIONS,
  ROUTES,
} from "./types.ts";

const OPERATIONS: readonly Operation[] = [...new Set(Object.values(ROUTE_OPERATIONS).flat())];
const RIGHTS: readonly ModelRights["status"][] = ["verified", "unverified", "revoked"];

/** Whether a value is a UTC instant with milliseconds. Only that form sorts as text. */
export function isInstant(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString() === value;
}

const isText = (value: unknown) => typeof value === "string" && value !== "";
const isListOf = (value: unknown, allowed: readonly unknown[]) =>
  Array.isArray(value) && value.every((item) => allowed.includes(item));

/**
 * Whether a model can be judged at all. Descriptors come from configuration, where a missing
 * expiry or a context of NaN would otherwise pass every later comparison.
 */
export function isUsable(model: ModelDescriptor): boolean {
  const { rights } = model as { rights: ModelRights | undefined };
  return (
    [model.id, model.adapterId, model.runtimeName, model.revision].every(isText) &&
    (model.weightsDigest === null || /^sha256:[0-9a-f]{64}$/.test(model.weightsDigest)) &&
    [model.tokenizer, model.quantization].every(isText) &&
    isListOf(model.operations, OPERATIONS) &&
    isListOf(model.routes, ROUTES) &&
    isCount(model.contextTokens) &&
    isCount(model.maxOutputTokens) &&
    (model.imageTokens === null || isCount(model.imageTokens)) &&
    CLASSIFICATIONS.includes(model.maxClassification) &&
    typeof model.enabled === "boolean" &&
    typeof rights === "object" &&
    isText(rights.license) &&
    RIGHTS.includes(rights.status) &&
    Array.isArray(rights.permittedPurposes) &&
    rights.permittedPurposes.every(isText) &&
    (rights.expiresAt === null || isInstant(rights.expiresAt))
  );
}

/** Only these two run on this machine. Anything else, known or not, is treated as hosted. */
export const isLocal = ({ hosting }: ModelAdapter): boolean =>
  hosting === "in_process" || hosting === "loopback";
