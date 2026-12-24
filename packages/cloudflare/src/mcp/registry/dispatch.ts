import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type Clock,
  compileSchema,
  type Context,
  type ErrorCode,
  isMutation,
  type Outcome,
  outcomeSchema,
  parseOutcome,
  type Provenance,
  requireContext,
} from "../../core/contracts/index.ts";
import type { ToolDescriptor } from "./descriptor.ts";
import { refuse, type Rule } from "./envelope.ts";
import type { GrantView, Registry, Tool } from "./registry.ts";
import { sanitize } from "./sanitize.ts";
import { aliasesIn } from "./schema.ts";

export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_OUTPUT_BYTES = 256 * 1024;

/** Whether a tool may be used at all. The provider requests it leads to are decided one by one. */
export interface ToolQuery {
  /** `release` comes after the adapter, so a permission lost meanwhile withholds the answer. */
  readonly stage: "call" | "release";
  readonly context: Context;
  readonly descriptor: ToolDescriptor;
  readonly registryRevision: Sha256;
  readonly grantRevision: string;
  readonly aliases: readonly string[];
  readonly input: Readonly<Record<string, unknown>>;
}
export interface ToolDecision {
  /** Anything but `true` is a denial. */
  readonly allowed: boolean;
  /** A rule name. It goes to the receipt and not to the caller. */
  readonly reason: string;
}

/** An admitted call. Adapters get this, and never see one that was refused. */
export interface AdmittedCall {
  readonly tool: Tool;
  readonly context: Context;
  readonly input: Readonly<Record<string, unknown>>;
  readonly inputDigest: Sha256;
  readonly aliases: readonly string[];
}
export type Adapter = (call: AdmittedCall, signal: AbortSignal) => Promise<Outcome<unknown>>;

export interface DispatchPorts {
  readonly registry: Registry;
  readonly clock: Pick<Clock, "now">;
  /** Whether the adapters answer from fixtures. It labels refusals, which have no adapter. */
  readonly evidenceClass: Provenance["evidenceClass"];
  /** Read again for each check, so that a revocation counts at once. `null` means none. */
  readonly grant: (context: Context) => GrantView | null;
  /** Asked with every call. A throw is a denial. */
  readonly authorize: (query: ToolQuery) => Promise<ToolDecision>;
  readonly adapter: Adapter;
}

export interface CallRequest {
  readonly tool: string;
  readonly input: unknown;
  /** The registry revision the caller listed. If another one is in force, the call is refused. */
  readonly expectedRevision?: string;
}

/** What happened, for the private receipt. */
export interface DispatchResult {
  readonly outcome: Outcome<unknown>;
  /** The rule that stopped the call here. `null` when the adapter's own outcome was passed on. */
  readonly rule: Rule | null;
  /** The reason policy gave. */
  readonly detail: string | null;
  readonly reachedAdapter: boolean;
  readonly inputDigest: Sha256 | null;
  readonly aliases: readonly string[];
  /** Provider identifiers that had to be hidden. More than none is a fault in an adapter. */
  readonly hidden: number;
}

/** The checks around every call, in order. Nothing reaches the adapter until all have passed. */
export async function dispatch(
  ports: DispatchPorts,
  given: Context,
  request: CallRequest,
  signal: AbortSignal,
): Promise<DispatchResult> {
  const { registry, clock } = ports;
  const tool = registry.get(request.tool);
  const seen = {
    detail: null as string | null,
    reachedAdapter: false,
    inputDigest: null as Sha256 | null,
    aliases: [] as readonly string[],
    hidden: 0,
  };
  const stop = (rule: Rule, answer?: Outcome<unknown>): DispatchResult => {
    const { provenance } = answer ?? { provenance: null };
    const own: Provenance = {
      operationId: tool ? `tool.${tool.descriptor.id}` : "tool.unknown",
      operationVersion: tool?.descriptor.version ?? 1,
      manifestDigest: registry.manifestDigest,
      evidenceClass: ports.evidenceClass,
      observedAt: new Date(clock.now()).toISOString(),
      // Requests that nobody reported are named as unknown. Zero would be a claim.
      coverage: {
        complete: false,
        items: null,
        pages: null,
        missing: seen.reachedAdapter && !provenance ? ["result", "request_count"] : ["result"],
      },
      requests: provenance?.requests ?? 0,
      providerRequestId: provenance?.providerRequestId ?? null,
    };
    return { outcome: refuse(rule, own), rule, ...seen };
  };

  let context: Context;
  try {
    context = requireContext(given);
  } catch {
    return stop("no_context");
  }
  if (!tool) return stop("unknown_tool");

  const usable = (): GrantView | Rule => {
    if (!(clock.now() < Date.parse(context.deadline))) return "deadline_exceeded";
    const grant = ports.grant(context);
    if (!grant) return "not_granted";
    if (grant.projectKey !== context.projectKey || grant.principalId !== context.principalId)
      return "not_granted";
    return registry.availability(tool, grant, context.environment, clock.now()) ?? grant;
  };
  const check = async (stage: ToolQuery["stage"], input: ToolQuery["input"]) => {
    const grant = usable();
    if (typeof grant === "string") return grant;
    try {
      const decision = await ports.authorize({
        stage,
        context,
        descriptor: tool.descriptor,
        registryRevision: registry.revision,
        grantRevision: grant.revision,
        aliases: seen.aliases,
        input,
      });
      seen.detail = decision.reason;
      if ((decision.allowed as unknown) !== true) return "policy_denied";
    } catch {
      seen.detail = "policy_threw";
      return "policy_denied";
    }
    // Policy may have taken a while.
    const still = usable();
    if (typeof still === "string") return still;
    return still.revision === grant.revision ? null : "policy_denied";
  };

  // Whether the tool may be used comes first, so a refusal says nothing about its arguments.
  const first = usable();
  if (typeof first === "string") return stop(first);
  if (request.expectedRevision !== undefined && request.expectedRevision !== registry.revision)
    return stop("stale_registry");

  let input: Record<string, unknown>;
  try {
    const json = canonicalize(request.input);
    if (Buffer.byteLength(json) > MAX_INPUT_BYTES) return stop("invalid_input");
    input = tool.checkInput(JSON.parse(json));
  } catch {
    return stop("invalid_input");
  }
  const inputDigest = structuredDigest("cloudflare/tool-input/v1", input);
  Object.assign(seen, { inputDigest, aliases: aliasesIn(input) });

  const denied = await check("call", input);
  if (denied) return stop(denied);
  if (signal.aborted) return stop("cancelled");

  // Once a write has left, only its adapter can say that it did not happen.
  const lost = (rule: Rule): Rule => (isMutation(tool.descriptor.risk) ? "outcome_unknown" : rule);
  let raw: unknown;
  seen.reachedAdapter = true;
  try {
    raw = await ports.adapter({ tool, context, input, inputDigest, aliases: seen.aliases }, signal);
  } catch {
    return stop(lost("adapter_failed"));
  }

  let answer: Outcome<unknown> | undefined;
  let problem: Rule | null = null;
  try {
    const json = canonicalize(raw);
    if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES) problem = "output_too_large";
    else answer = parseOutcome(JSON.parse(json), checkAnswer);
  } catch {
    problem = "malformed_output";
  }
  const withheld = await check("release", input);
  if (withheld) return stop(lost(withheld), answer);
  if (!answer) return stop(lost(problem ?? "malformed_output"));

  const { nextCursor, ...rest } = answer;
  // A cursor is sealed text. Its parts mean nothing and must not be replaced.
  const clean = sanitize(rest);
  if (!clean || (nextCursor !== null && !sanitize(nextCursor)))
    return stop(lost("output_blocked"), answer);
  seen.hidden = clean.hidden;
  const outcome = { ...(clean.value as typeof rest), nextCursor } as Outcome<unknown>;
  if (outcome.data !== null) {
    try {
      tool.checkOutput(outcome.data);
    } catch {
      return stop(lost("malformed_output"), answer);
    }
  } else if (outcome.error && !isRuleName(outcome.error.reason)) {
    const error = { ...outcome.error, reason: "withheld" };
    return { outcome: { ...outcome, error } as Outcome<unknown>, rule: null, ...seen };
  }
  return { outcome, rule: null, ...seen };
}

/** Everything but the data, which the tool's own schema covers. */
const checkAnswer = compileSchema<Outcome<unknown>>(
  outcomeSchema({ type: "object", additionalProperties: true }),
  "malformed_response",
);

/** Reasons name a rule or a place. A longer text could be a provider's or an attacker's. */
const isRuleName = (reason: string): boolean => /^[\w /.:,()-]{1,100}$/.test(reason);

export const errorCode = ({ outcome }: DispatchResult): ErrorCode | null =>
  outcome.error?.code ?? null;

/** The outcome as an MCP `tools/call` result. A partial answer is not an error, but says so. */
export function toCallResult(outcome: Outcome<unknown>): {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
} {
  const structuredContent = { ...outcome };
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError: outcome.data === null,
  };
}
