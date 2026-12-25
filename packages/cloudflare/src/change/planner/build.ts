import { isPlainObject } from "@generatedart/contracts";
import {
  ConnectorError,
  type ResourceKind,
  type ResourceRef,
  type Schema,
} from "../../core/contracts/index.ts";
import type { JsonObject, PlanDraft, State, StepCall } from "./model.ts";

// Small parts that the kinds of change share.

export type Row = Readonly<Record<string, unknown>>;

export const DAY = 86_400;

/** Stands for something that the grant has no alias for. No alias looks like this. */
export const FOREIGN = "(not granted)";

export const conflict = (what: string) => new ConnectorError("conflict", what);

export const row = (value: unknown): Row => {
  if (isPlainObject(value)) return value;
  throw new ConnectorError("malformed_response", "an answer is not an object");
};

export const rows = (value: unknown): Row[] => {
  if (Array.isArray(value)) return value.map(row);
  throw new ConnectorError("malformed_response", "an answer is not a list");
};

const scopeOf =
  (kind: ResourceKind) =>
  (target: ResourceRef): ResourceRef => ({ ...target, kind, alias: target.scopeAlias });
/** The account or zone that a resource belongs to. */
export const accountOf = scopeOf("account");
export const zoneOf = scopeOf("zone");

/** An object schema without optional or unknown fields. */
export const closed = (properties: Readonly<Record<string, Schema>>): Schema => ({
  ...{ type: "object", additionalProperties: false, properties },
  required: Object.keys(properties),
});
export const integer = (minimum: number, maximum: number): Schema => ({
  ...{ type: "integer", minimum, maximum },
});
export const orNull = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });

export const call = (
  operationId: string,
  target: ResourceRef,
  body: JsonObject,
  observer: string,
  expected: State,
  summary: string,
): StepCall => ({ operationId, target, params: {}, body, files: [], observer, expected, summary });

export const requireState = (state: State): JsonObject => {
  if (state === null) throw conflict("the resource does not exist");
  return state;
};

/** An impact of which quota and cost are not known. */
export const impact = (
  notes: readonly string[],
  affects: readonly ResourceRef[] = [],
): PlanDraft["impact"] => ({ affects, notes, quota: null, cost: null });

/** Nothing to do. The planner tells the caller so. */
export const NOTHING: PlanDraft = { steps: [], impact: impact([]), recoveryLimits: [] };

const person = (name: string) =>
  name
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Mn}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/^[ @]+| $/g, "")
    .toLowerCase();
/**
 * Two spellings of one name are one person: case, spaces, invisible characters and a leading @
 * do not count. It cannot know that somebody has two names.
 */
export const isSamePerson = (a: string, b: string): boolean => person(a) === person(b);
