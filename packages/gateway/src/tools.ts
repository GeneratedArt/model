import { Ajv, type ValidateFunction } from "ajv";
import { GatewayError } from "./errors.ts";
import type { ProposedCall, ToolDefinition } from "./types.ts";

/**
 * Whether a schema fixes everything a value may contain, at every depth. An open object or
 * an untyped value inside a closed one would let a model pass arguments nobody declared.
 */
function isClosed(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return false;
  const s = schema as Record<string, unknown>;
  if ("const" in s || Array.isArray(s["enum"])) return true;
  for (const key of ["anyOf", "oneOf"]) {
    const options = s[key];
    if (Array.isArray(options)) return options.length > 0 && options.every(isClosed);
  }
  switch (s["type"]) {
    case "object":
      return (
        s["additionalProperties"] === false &&
        s["patternProperties"] === undefined &&
        Object.values(s["properties"] ?? {}).every(isClosed)
      );
    case "array":
      return s["prefixItems"] === undefined && isClosed(s["items"]);
    case "string":
    case "number":
    case "integer":
    case "boolean":
    case "null":
      return true;
    default:
      return false;
  }
}

/**
 * The tools a model may propose. Models never supply schemas, and requests name tools that
 * are already registered here.
 */
export class ToolRegistry {
  readonly #tools = new Map<string, { definition: ToolDefinition; validate: ValidateFunction }>();

  constructor(definitions: readonly ToolDefinition[]) {
    const ajv = new Ajv({ strict: true, allErrors: false });
    for (const definition of definitions) {
      const { name, parameters } = definition;
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw new Error("tool name is not valid");
      if (this.#tools.has(name)) throw new Error(`tool ${name} is registered twice`);
      if (parameters["type"] !== "object" || !isClosed(parameters)) {
        throw new Error(`tool ${name} must take a closed object at every depth`);
      }
      this.#tools.set(name, { definition, validate: ajv.compile(parameters) });
    }
  }

  get(name: string): ToolDefinition {
    const tool = this.#tools.get(name);
    if (tool === undefined) throw new GatewayError("unknown_tool", "tool_not_registered");
    return tool.definition;
  }

  /** Accepts a proposal only if the request offered the tool and the arguments fit its schema. */
  check(offered: readonly string[], name: string, argumentsJson: string): ProposedCall {
    const tool = offered.includes(name) ? this.#tools.get(name) : undefined;
    if (tool === undefined) throw new GatewayError("invalid_tool_call", "tool_not_offered");
    let value: unknown;
    try {
      value = JSON.parse(argumentsJson);
    } catch {
      throw new GatewayError("invalid_tool_call", "arguments_not_json");
    }
    if (!tool.validate(value)) {
      throw new GatewayError("invalid_tool_call", "arguments_do_not_match_schema");
    }
    return { name, arguments: value as Record<string, unknown> };
  }
}
