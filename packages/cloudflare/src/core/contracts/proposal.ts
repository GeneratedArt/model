import { isPlainObject, sha256, structuredDigest, type Sha256 } from "@generatedart/contracts";
import { ConnectorError } from "./errors.ts";
import type { MutationCall, ResolvedTarget } from "./ports.ts";
import { parseResourceRef, refKey, type ResourceRef } from "./resource.ts";

export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json;
}

export interface ProposedFile {
  readonly name: string;
  readonly contentType: string;
  readonly digest: Sha256;
}

/**
 * A call as a plan holds it and as somebody approves it. Two placeholders keep provider values
 * out of it, and the executor fills them in right before sending:
 * - `{ "$id": "zone_id", "of": ResourceRef }` is an ID from the caller's grant.
 * - `{ "$see": "versions", "of": ResourceRef, "output": "v3" }` is an output of an observer.
 */
export interface ProposedCall {
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly params: JsonObject;
  readonly body: JsonObject;
  readonly files: readonly ProposedFile[];
}

export type Placeholder =
  | { readonly kind: "id"; readonly name: string; readonly of: ResourceRef }
  | {
      readonly kind: "see";
      readonly observer: string;
      readonly output: string;
      readonly of: ResourceRef;
    };

const mismatch = (reason: string) => new ConnectorError("plan_mismatch", reason);

/** Reads a placeholder. Null for any other value. Something that only looks like one throws. */
export function placeholderOf(value: Json): Placeholder | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.some((key) => key.startsWith("$"))) return null;
  const { $id: name, $see: observer, output } = value;
  const shape = keys.toSorted().join();
  if (shape === "$id,of" && typeof name === "string") {
    return { kind: "id", name, of: parseResourceRef(value["of"]) };
  }
  if (shape === "$see,of,output" && typeof observer === "string" && typeof output === "string") {
    return { kind: "see", observer, output, of: parseResourceRef(value["of"]) };
  }
  throw mismatch("a placeholder is malformed");
}

/** Every placeholder in a value. */
export function placeholdersIn(value: Json): Placeholder[] {
  const found = placeholderOf(value);
  if (found !== null) return [found];
  if (typeof value !== "object" || value === null) return [];
  return Object.values<Json>(value).flatMap(placeholdersIn);
}

/** What an approval says about one request. It covers the placeholders, not their values. */
export const requestDigest = (call: ProposedCall): Sha256 => {
  const { operationId, target, params, body, files } = call;
  return structuredDigest("cloudflare-request/v1", {
    ...{ operationId, target, params, body },
    files: files.map(({ name, contentType, digest }) => ({ name, contentType, digest })),
  });
};

/** Longest value that an observer may put into a request. */
const MAX_SEEN = 4096;

/**
 * Checks that a call is one that its approval covers, and that filling in the placeholders is
 * the only difference. An ID must be the granted one. What an observer saw cannot be checked
 * here, only that it is a plain string. Pure, so that a signer can ask it again on its own.
 */
export function requireProposed(
  call: MutationCall,
  resolve: (ref: ResourceRef) => ResolvedTarget | null,
): void {
  const { proposed, approval } = call;
  const digest = requestDigest(proposed);
  const isApproved = approval.binding.steps.some(
    (step) =>
      step.requestDigest === digest &&
      step.operationId === proposed.operationId &&
      refKey(step.target) === refKey(proposed.target),
  );
  if (!isApproved) throw mismatch("the approval does not cover this request");

  const isFilled = (value: unknown, wanted: Json): boolean => {
    const placeholder = placeholderOf(wanted);
    if (placeholder !== null) {
      if (typeof value !== "string") return false;
      if (placeholder.kind === "see") return value.length <= MAX_SEEN && !/\p{Cc}/u.test(value);
      const { of, name } = placeholder;
      const { pathIds = {} } =
        of.environment === call.target.environment ? (resolve(of) ?? {}) : {};
      return pathIds[name] === value;
    }
    if (Array.isArray(wanted)) {
      const list = wanted as readonly Json[];
      return (
        Array.isArray(value) &&
        value.length === list.length &&
        list.every((one, i) => isFilled(value[i], one))
      );
    }
    if (!isPlainObject(wanted)) return value === wanted;
    const entries = Object.entries(wanted);
    return (
      isPlainObject(value) &&
      Object.keys(value).length === entries.length &&
      entries.every(([key, one]) => Object.hasOwn(value, key) && isFilled(value[key], one))
    );
  };
  const files = call.files ?? [];
  const isSame =
    call.operationId === proposed.operationId &&
    refKey(call.target) === refKey(proposed.target) &&
    isFilled(call.params ?? {}, proposed.params) &&
    isFilled(call.body ?? {}, proposed.body) &&
    files.length === proposed.files.length &&
    proposed.files.every(({ name, contentType, digest: wanted }, i) => {
      const file = files[i];
      return (
        file?.name === name && file.contentType === contentType && sha256(file.bytes) === wanted
      );
    });
  if (!isSame) throw mismatch("the request is not the approved one");
}
