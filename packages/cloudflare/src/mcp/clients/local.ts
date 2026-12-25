import {
  type Gateway,
  GatewayError,
  type GatewayRequest,
  type Message,
  type ToolDefinition,
} from "@generatedart/gateway";
import type { Context, Outcome } from "../../core/contracts/index.ts";
import type { ToolListing } from "../registry/index.ts";
import type { Connector } from "../server/connector.ts";

/** Listed tools in the form the model gateway takes. The gateway checks arguments itself. */
export const toolDefinitions = (tools: readonly ToolListing[]): ToolDefinition[] =>
  tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    parameters: inputSchema,
  }));

export interface LocalAgent {
  /** Built with the `toolDefinitions` of this connector. */
  readonly gateway: Pick<Gateway, "run">;
  readonly connector: Pick<Connector, "tools" | "invoke">;
  /** Makes the context of each call from the supervisor's grant, never from model output. */
  readonly context: () => Context;
  /** Times the model may be asked. The last answer without a call ends the run. */
  readonly maxRounds: number;
}

export interface LocalRun {
  /**
   * `unsupported` means that no listed model can propose tool calls. It is not a failure of
   * the task, and it is not retried with free text, which would have to be guessed at.
   */
  readonly state: "answered" | "unsupported" | "stopped";
  /** Why it stopped. A code, never model output. */
  readonly reason: string | null;
  readonly text: string | null;
  readonly calls: readonly { readonly tool: string; readonly outcome: Outcome<unknown> }[];
  /** `observed` only if every answer of the model and of the tools was. Null without any. */
  readonly evidenceClass: "synthetic" | "observed" | null;
}

/**
 * Runs a task on a local model. The model proposes, the gateway checks the proposal against
 * the offered schemas, and the connector decides as for any other client.
 */
export async function runLocal(
  agent: LocalAgent,
  request: Omit<GatewayRequest, "input">,
  messages: readonly Message[],
  signal?: AbortSignal,
): Promise<LocalRun> {
  const calls: { tool: string; outcome: Outcome<unknown> }[] = [];
  const talk = [...messages];
  let evidenceClass: LocalRun["evidenceClass"] = null;
  // One synthetic part makes the whole run synthetic.
  const note = (found: "synthetic" | "observed") => {
    if (evidenceClass !== "synthetic") evidenceClass = found;
  };
  const end = (state: LocalRun["state"], reason: string | null, text: string | null = null) => ({
    ...{ state, reason, text, calls, evidenceClass },
  });
  for (let round = 0; round < agent.maxRounds; round++) {
    // Listed again each time, so a tool that was revoked is no longer offered.
    const tools = agent.connector.tools(agent.context()).map(({ name }) => name);
    if (tools.length === 0) return end("stopped", "no_tools");
    let result;
    try {
      const input = { operation: "propose_tool", messages: [...talk], tools } as const;
      result = await agent.gateway.run({ ...request, input }, signal);
    } catch (error) {
      if (!(error instanceof GatewayError)) return end("stopped", "internal_error");
      const incapable =
        error.code === "no_route" &&
        error.rejections.length > 0 &&
        error.rejections.every(({ reason }) => reason === "operation_not_supported");
      return incapable ? end("unsupported", "no_tool_calls") : end("stopped", error.code);
    }
    note(result.evidenceClass);
    if (result.output.kind !== "text") return end("stopped", "malformed_response");
    const { text, finish, proposedCalls } = result.output;
    if (finish !== "stop") return end("stopped", finish);
    if (proposedCalls.length === 0) return end("answered", null, text);
    talk.push({ role: "assistant", content: JSON.stringify({ text, calls: proposedCalls }) });
    for (const { name, arguments: input } of proposedCalls) {
      const outcome = await agent.connector.invoke(name, input, agent.context(), signal);
      calls.push({ tool: name, outcome });
      note(outcome.provenance.evidenceClass);
      // Nobody may go on before the provider has been read, least of all a model.
      if (outcome.status === "unknown") return end("stopped", "outcome_unknown");
      talk.push({ role: "tool", content: JSON.stringify(outcome) });
    }
  }
  return end("stopped", "too_many_rounds");
}
