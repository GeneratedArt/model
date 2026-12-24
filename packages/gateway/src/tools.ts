import { Ajv, type ValidateFunction } from "ajv";
import { GatewayError } from "./errors.ts";
import type { ProposedCall, ToolDefinition } from "./types.ts";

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
      if (parameters["type"] !== "object" || parameters["additionalProperties"] !== false) {
        throw new Error(`tool ${name} must take a closed object`);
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
