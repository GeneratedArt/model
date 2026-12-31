import { Ajv, type SchemaObject } from "ajv";
import { canonicalize, isPlainObject } from "@generatedart/contracts";
import { ConnectorError, type ErrorCode } from "./errors.ts";

/**
 * One version for every shape in this directory: context, resource, descriptor, outcome, proposal,
 * event. They change together, so a breaking change to any of them needs a new number.
 */
export const CONTRACT_VERSION = 1;

/** Larger inputs and results are refused before they are checked. */
export const MAX_DOCUMENT_BYTES = 1_048_576;

const ajv = new Ajv({
  strict: true,
  allErrors: false,
  strictRequired: false,
  ownProperties: true,
  allowUnionTypes: true,
});

/** Keywords that hold schemas by name, by list, or as one schema. */
const BY_NAME = ["properties", "$defs"];
const BY_LIST = ["oneOf", "anyOf", "allOf"];
const AS_ONE = ["items", "additionalProperties"];
/** These hold schemas too. Nothing here needs them, so they are refused and not looked into. */
const UNUSED = [
  ...["if", "then", "else", "not", "contains", "propertyNames", "patternProperties"],
  ...["dependentSchemas", "dependencies", "prefixItems", "unevaluatedItems", "definitions"],
];

/** Every object must say what else it allows. Forgetting it would accept any property. */
function requireClosed(schema: unknown, at: string): void {
  if (typeof schema === "boolean") return;
  if (!isPlainObject(schema)) throw new TypeError(`not a schema at ${at}`);
  const unused = UNUSED.find((key) => schema[key] !== undefined);
  if (unused !== undefined) throw new TypeError(`the keyword ${unused} is not supported at ${at}`);
  const isObject = [schema["type"]].flat().includes("object");
  if (isObject && schema["additionalProperties"] === undefined) {
    throw new TypeError(`object schema is open at ${at}`);
  }
  for (const key of BY_NAME) {
    for (const [name, one] of Object.entries(schema[key] ?? {})) {
      requireClosed(one, `${at}/${key}/${name}`);
    }
  }
  for (const key of BY_LIST) {
    ((schema[key] ?? []) as unknown[]).forEach((one, i) => {
      requireClosed(one, `${at}/${key}/${i}`);
    });
  }
  for (const key of AS_ONE) {
    if (schema[key] !== undefined) requireClosed(schema[key], `${at}/${key}`);
  }
}

export type Schema = SchemaObject;
export type Check<T> = (value: unknown) => T;

function snapshotJson(value: unknown, depth = 0): unknown {
  if (depth > 64) throw new RangeError("nesting is too deep");
  if (Array.isArray(value)) return Array.from(value, (item) => snapshotJson(item, depth + 1));
  if (!isPlainObject(value)) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype)
    throw new TypeError("only plain objects are serializable");
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, snapshotJson(item, depth + 1)]),
  );
}

/**
 * Compiles a JSON Schema into a check that returns the checked plain-data snapshot, or throws a
 * `ConnectorError` that names the location and the rule but not the value. A schema whose
 * objects do not set `additionalProperties` is a programming error and does not compile.
 */
export function compileSchema<T>(schema: Schema, code: ErrorCode = "invalid_request"): Check<T> {
  requireClosed(schema, "#");
  const validate = ajv.compile(schema);
  return (value) => {
    let snapshot: unknown;
    let bytes: number;
    try {
      snapshot = snapshotJson(value);
      bytes = Buffer.byteLength(canonicalize(snapshot));
    } catch {
      throw new ConnectorError(code, "value is not plain JSON");
    }
    if (bytes > MAX_DOCUMENT_BYTES) throw new ConnectorError(code, "value is too large");
    if (!validate(snapshot)) {
      const [error] = validate.errors ?? [];
      throw new ConnectorError(code, `${location(error?.instancePath)}: ${error?.keyword ?? "?"}`);
    }
    return snapshot as T;
  };
}

/** A path may contain property names chosen by whoever sent the value. */
function location(path = ""): string {
  const known = /^(\/[A-Za-z][A-Za-z0-9_]{0,39}|\/\d{1,6})*$/.test(path);
  return known ? path || "/" : "(unnamed)";
}
