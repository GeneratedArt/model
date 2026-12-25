import {
  ALIAS_PATTERN,
  approvalFor,
  type Risk,
  type Schema,
} from "../../../core/contracts/index.ts";
import { DESCRIPTOR_SCHEMA_VERSION, type ToolDescriptor } from "../descriptor.ts";
import { REF_PATTERN } from "../schema.ts";

export const text = (maxLength: number) => ({ type: "string", maxLength });
export const oneOf = (...values: string[]) => ({ type: "string", enum: values });
export const list = (items: Schema, maxItems = 100) => ({ type: "array", maxItems, items });
export const orNull = (schema: Schema) => ({ oneOf: [schema, { type: "null" }] });
export const range = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });

export const alias = { type: "string", maxLength: 63, pattern: ALIAS_PATTERN };
export const ref = { type: "string", maxLength: 77, pattern: REF_PATTERN };
export const digest = { type: "string", maxLength: 71, pattern: "^sha256:[0-9a-f]{64}$" };
export const instant = {
  type: "string",
  maxLength: 24,
  pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$",
};
export const flag = { type: "boolean" };
export const count = { type: "integer", minimum: 0 };
export const page = { limit: range(1, 100), cursor: text(8192) };

/** Every property is required unless its name ends in `?`. */
export function object(fields: Record<string, Schema>): Schema {
  const names = Object.keys(fields);
  return {
    type: "object",
    additionalProperties: false,
    required: names.filter((name) => !name.endsWith("?")),
    properties: Object.fromEntries(
      Object.entries(fields).map(([name, schema]) => [name.replace(/\?$/, ""), schema]),
    ),
  };
}
/** The same fields, each of them optional. */
export const optional = (fields: Record<string, Schema>) =>
  Object.fromEntries(Object.entries(fields).map(([name, schema]) => [`${name}?`, schema]));

/** A half-open window in UTC. */
export const window = object({ start: instant, end: instant });

/** What is missing belongs in the provenance of the outcome, not in the data. */
export const items = (item: Record<string, Schema>, maxItems = 100) =>
  object({ items: list(object(item), maxItems) });

interface Common {
  readonly scope: ToolDescriptor["scopeClass"];
  readonly input: Record<string, Schema>;
  readonly output: Schema;
  readonly version?: number;
  readonly enabled?: boolean;
}
type Source = { readonly ops: readonly string[] } | { readonly local: string };

function tool(risk: Risk, id: string, description: string, from: Common & Source): ToolDescriptor {
  return {
    schemaVersion: DESCRIPTOR_SCHEMA_VERSION,
    id,
    version: from.version ?? 1,
    description,
    inputSchema: object(from.input),
    outputSchema: from.output,
    transportOpIds: "ops" in from ? from.ops : [],
    localAlgorithm: "local" in from ? from.local : null,
    scopeClass: from.scope,
    risk,
    approvalClass: approvalFor(risk),
    enabled: from.enabled ?? true,
  };
}
export const read = (id: string, description: string, from: Common & Source) =>
  tool("READ", id, description, from);
export const plan = (id: string, description: string, from: Common & Source) =>
  tool("PLAN", id, description, from);
export const write = (id: string, description: string, from: Common & Source) =>
  tool("DEV_WRITE", id, description, {
    ...from,
    input: { ...from.input, planRef: ref, approvalRef: ref },
  });
