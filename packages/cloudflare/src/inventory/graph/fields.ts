import { isPlainObject } from "@generatedart/contracts";
import { ConnectorError, RESOURCE_REF_SCHEMA, type ResourceRef, type Schema } from "../../index.ts";

/**
 * One description gives the JSON Schema that a tool publishes and the reader that reduces the
 * provider's data to it. A reader copies named fields only, so a field nobody described cannot reach
 * an answer.
 */
export interface Field<T> {
  schema: Schema;
  /** Throws `malformed_response` when the value does not fit. */
  read: (value: unknown) => T;
  /** Where to look in the source, such as `metadata.created_on`. The own name when missing. */
  path?: string;
}

const reject = (): never => {
  throw new ConnectorError("malformed_response", "a field does not match its schema");
};

export const text = (pattern: RegExp, maxLength = 128): Field<string> => ({
  schema: { type: "string", pattern: pattern.source, maxLength },
  read: (v) => (typeof v === "string" && v.length <= maxLength && pattern.test(v) ? v : reject()),
});
/** A short technical word: a version, a date, a model name. Printable, without markup. */
export const word = text(/^[A-Za-z0-9@/_.:+-]{1,128}$/);
export const integer = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER): Field<number> => ({
  schema: { type: "integer", minimum, maximum },
  read: (v) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= minimum && v <= maximum ? v : reject(),
});
export const percentage: Field<number> = {
  schema: { type: "number", minimum: 0, maximum: 100 },
  read: (v) => (typeof v === "number" && v >= 0 && v <= 100 ? v : reject()),
};
export const flag: Field<boolean> = {
  schema: { type: "boolean" },
  read: (v) => (typeof v === "boolean" ? v : reject()),
};
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:\d\d)$/;
/** Normalizes any ISO 8601 instant to UTC with milliseconds. */
export const instant: Field<string> = {
  schema: { type: "string", maxLength: 24 },
  read: (v) => {
    const time = typeof v === "string" && INSTANT.test(v) ? Date.parse(v) : NaN;
    return Number.isNaN(time) ? reject() : new Date(time).toISOString();
  },
};
/** A value the provider may extend. One we do not know is `unknown`, never a guess. */
export const oneOf = <const T extends string>(...known: T[]): Field<T | "unknown"> => ({
  schema: { enum: [...known.filter((k) => k !== "unknown"), "unknown"] },
  read: (v) => {
    if (typeof v !== "string") return reject();
    return known.find((k) => k === v) ?? "unknown";
  },
});
/** Null and absent both read as null: the provider did not say. */
export const optional = <T>(field: Field<T>): Field<T | null> => ({
  ...field,
  schema: { anyOf: [field.schema, { type: "null" }] },
  read: (v) => (v === undefined || v === null ? null : field.read(v)),
});
export const listOf = <T>(field: Field<T>, maxItems = 200): Field<T[]> => ({
  schema: { type: "array", items: field.schema, maxItems },
  read: (v) => (Array.isArray(v) && v.length <= maxItems ? v.map((x) => field.read(x)) : reject()),
});
export const at = <T>(path: string, field: Field<T>): Field<T> => ({ ...field, path });

/** A value the adapter computed itself. It is described for the output and never read. */
export const given = <T>(schema: Schema): Field<T> => ({ schema, read: reject });
export const reference = given<ResourceRef>(RESOURCE_REF_SCHEMA);

export type Shape<F> = { [K in keyof F]: F[K] extends Field<infer T> ? T : never };

export function shape<F extends Record<string, Field<unknown>>>(fields: F): Field<Shape<F>> {
  return {
    schema: {
      type: "object",
      additionalProperties: false,
      required: Object.keys(fields),
      properties: Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.schema])),
    },
    read: (value) => {
      if (!isPlainObject(value)) return reject();
      return Object.fromEntries(
        Object.entries(fields).map(([key, field]) => [
          key,
          field.read(dig(value, field.path ?? key)),
        ]),
      ) as Shape<F>;
    },
  };
}

/** The value at a dotted path, or undefined. */
export function dig(value: unknown, path: string): unknown {
  let found = value;
  for (const step of path.split(".")) {
    found = isPlainObject(found) && Object.hasOwn(found, step) ? found[step] : undefined;
  }
  return found;
}

/** The provider's list at a path. Anything else is malformed, not an empty list. */
export function rows(value: unknown, path?: string): unknown[] {
  const found = path === undefined ? value : dig(value, path);
  return Array.isArray(found) ? found : reject();
}
