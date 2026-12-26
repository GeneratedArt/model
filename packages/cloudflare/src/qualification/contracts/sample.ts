import { ALIAS_PATTERN, type Schema } from "../../core/contracts/index.ts";

const at = "2026-01-01T00:00:00.000Z";
const BY_PATTERN: Readonly<Record<string, string>> = {
  [ALIAS_PATTERN]: "gallery-api",
  "^[a-z]{2,12}_[A-Za-z0-9_-]{8,64}$": "ref_fixture_0001",
  "^sha256:[0-9a-f]{64}$": `sha256:${"a".repeat(64)}`,
  "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$": at,
};

/**
 * The smallest value that fits a tool schema, with every optional property present or absent. A
 * keyword or pattern it does not know is an error, so that a new kind of schema is not skipped.
 */
export function sample(schema: Schema, optional: boolean): unknown {
  if ("const" in schema) return schema["const"];
  if (Array.isArray(schema["enum"])) return (schema["enum"] as unknown[])[0];
  if (Array.isArray(schema["oneOf"]))
    return sample((schema["oneOf"] as Schema[])[0] ?? {}, optional);
  switch (schema["type"]) {
    case "object": {
      const properties = (schema["properties"] ?? {}) as Record<string, Schema>;
      const required = (schema["required"] ?? []) as string[];
      return Object.fromEntries(
        Object.entries(properties)
          .filter(([name]) => optional || required.includes(name))
          .map(([name, child]) => [name, sample(child, optional)]),
      );
    }
    case "array": {
      const least = Number(schema["minItems"] ?? 0);
      const length = Math.max(least, optional ? 1 : 0);
      return Array.from({ length }, () => sample(schema["items"] as Schema, optional));
    }
    case "string": {
      const pattern = schema["pattern"] as string | undefined;
      if (pattern === undefined) return "x".repeat(Number(schema["minLength"] ?? 1));
      const known = BY_PATTERN[pattern];
      if (known === undefined) throw new Error("no sample for a pattern");
      return known;
    }
    case "integer":
    case "number":
      return Number(schema["minimum"] ?? 0);
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      throw new Error("no sample for a schema type");
  }
}
