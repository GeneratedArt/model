import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type AuthorizationDecision,
  type Clock,
  compileSchema,
  type Context,
  type ErrorCode,
  isMutation,
  type Outcome,
  outcomeSchema,
  parseOutcome,
  partial,
  type Provenance,
  requireContext,
} from "../../core/contracts/index.ts";
import type { ToolDescriptor } from "./descriptor.ts";
import { refuse, type Rule } from "./envelope.ts";
import type { GrantView, Registry, Tool } from "./registry.ts";
import { sanitize, withoutHidden } from "./sanitize.ts";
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
/** An admitted call. Adapters get this, and never see one that was refused. */
export interface AdmittedCall {
  readonly tool: Tool;
  readonly context: Context;
  readonly input: Readonly<Record<string, unknown>>;
  readonly inputDigest: Sha256;
  readonly aliases: readonly string[];
  readonly policyRevision: string | null;
  readonly grantRevision: string | null;
}
export type Adapter = (call: AdmittedCall, signal: AbortSignal) => Promise<Outcome<unknown>>;

export interface DispatchPorts {
  readonly registry: Registry;
  readonly clock: Pick<Clock, "now">;
  /** Whether the adapters answer from fixtures. It labels refusals, which have no adapter. */
  readonly evidenceClass: Provenance["evidenceClass"];
  /** Read again for each check, so that a revocation counts at once. `null` means none. */
  readonly grant: (context: Context) => GrantView | null;
  /** Asked with every call. Anything but `allowed: true` is a denial, and so is a throw. */
  readonly authorize: (query: ToolQuery) => Promise<AuthorizationDecision>;
  /** What answers a tool. A tool without one is refused. */
  readonly adapterFor: (toolId: string) => Adapter | undefined;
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
  /** The reason policy gave. It is for the receipt and not for the caller. */
  readonly detail: string | null;
  readonly policyRevision: string | null;
  readonly grantRevision: string | null;
  readonly reachedAdapter: boolean;
  readonly inputDigest: Sha256 | null;
  readonly aliases: readonly string[];
  /** Provider identifiers that had to be hidden. More than none is a fault in an adapter. */
  readonly hidden: number;
}

/** The outcome of a call that a rule stopped. */
export function refusal(
  rule: Rule,
  { registry, clock, evidenceClass }: Pick<DispatchPorts, "registry" | "clock" | "evidenceClass">,
  toolId: string,
  after: { reachedAdapter: boolean; provenance: Provenance | null } | null = null,
): Outcome<never> {
  const tool = registry.get(toolId)?.descriptor;
  // Requests that nobody reported are named as unknown. Zero would be a claim.
  const uncounted = after !== null && after.reachedAdapter && after.provenance === null;
  return refuse(rule, {
    operationId: tool ? `tool.${tool.id}` : "tool.unknown",
    operationVersion: tool?.version ?? 1,
    manifestDigest: registry.manifestDigest,
    evidenceClass,
    observedAt: new Date(clock.now()).toISOString(),
    coverage: {
      complete: false,
      items: null,
      pages: null,
      missing: uncounted ? ["result", "request_count"] : ["result"],
    },
    requests: after?.provenance?.requests ?? 0,
    providerRequestId: after?.provenance?.providerRequestId ?? null,
  });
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
    policyRevision: null as string | null,
    grantRevision: null as string | null,
    reachedAdapter: false,
    inputDigest: null as Sha256 | null,
    aliases: [] as readonly string[],
    hidden: 0,
  };
  const stop = (rule: Rule, answer?: Outcome<unknown>): DispatchResult => {
    const outcome = refusal(rule, ports, request.tool, {
      reachedAdapter: seen.reachedAdapter,
      provenance: answer?.provenance ?? null,
    });
    return { outcome, rule, ...seen };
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
  let admitted: { grant: string; policy: string } | null = null;
  const check = async (
    stage: ToolQuery["stage"],
    input: ToolQuery["input"],
    answer?: Outcome<unknown>,
  ) => {
    const grant = usable();
    if (typeof grant === "string") return grant;
    // The local findings adapter filters its stored rows again after its last engine await.
    // Preserve that reviewed partial-result contract. Provider calls and other adapters
    // have no such release contract and must keep the original grant revision.
    const recheckedFindings =
      stage === "release" &&
      tool.descriptor.id === "inspect_security_findings" &&
      tool.descriptor.localAlgorithm === "findings.list" &&
      answer?.status === "partial" &&
      answer.provenance.operationId === "findings.inspect" &&
      answer.provenance.requests === 0 &&
      answer.provenance.coverage.missing.includes("resources: not_granted");
    if (admitted !== null && admitted.grant !== grant.revision && !recheckedFindings)
      return "policy_denied";
    seen.grantRevision = grant.revision;
    const query = {
      stage,
      context,
      descriptor: tool.descriptor,
      registryRevision: registry.revision,
      grantRevision: grant.revision,
      aliases: seen.aliases,
      input,
    };
    try {
      const decision = await untilAborted(() => ports.authorize(query), signal);
      seen.detail = decision.reason;
      seen.policyRevision = decision.policyRevision;
      if ((decision.allowed as unknown) !== true) return "policy_denied";
      if (
        decision.grantRevision !== grant.revision ||
        (admitted !== null && admitted.policy !== decision.policyRevision)
      )
        return "policy_denied";
    } catch {
      const ended = abortRule(signal);
      if (ended) return ended;
      seen.detail = "policy_threw";
      return "policy_denied";
    }
    // Policy may have taken a while.
    const still = usable();
    if (typeof still === "string") return still;
    if (still.revision !== grant.revision) return "policy_denied";
    if (stage === "call") admitted = { grant: grant.revision, policy: seen.policyRevision };
    return null;
  };

  // Whether the tool may be used comes first, so a refusal says nothing about its arguments.
  const first = usable();
  if (typeof first === "string") return stop(first);
  const adapter = ports.adapterFor(request.tool);
  if (!adapter) return stop("no_adapter");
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
  const ended = abortRule(signal);
  if (ended) return stop(ended);

  // Once a write has left, only its adapter can say that it did not happen.
  const lost = (rule: Rule): Rule => (isMutation(tool.descriptor.risk) ? "outcome_unknown" : rule);
  let raw: unknown;
  seen.reachedAdapter = true;
  try {
    const { aliases, policyRevision, grantRevision } = seen;
    const call = { tool, context, input, inputDigest, aliases, policyRevision, grantRevision };
    raw = await untilAborted(() => adapter(call, signal), signal);
  } catch {
    return stop(lost(abortRule(signal) ?? "adapter_failed"));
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
  const withheld = await check("release", input, answer);
  if (withheld) return stop(lost(withheld), answer);
  if (!answer) return stop(lost(problem ?? "malformed_output"));

  const { nextCursor, ...rest } = answer;
  const clean = sanitize(rest);
  // A cursor is sealed text, so it can hold no identifier. Replacing a part would only break it.
  const cursor = nextCursor === null ? { hidden: 0 } : sanitize(nextCursor);
  if (!clean || !cursor || cursor.hidden > 0) {
    seen.hidden = (clean?.hidden ?? 0) + (cursor?.hidden ?? 0);
    return stop(lost("output_blocked"), answer);
  }
  seen.hidden = clean.hidden;
  let outcome = plainly({ ...(clean.value as typeof rest), nextCursor } as Outcome<unknown>);
  const fits = (data: unknown) => {
    try {
      tool.checkOutput(data);
      return true;
    } catch {
      return false;
    }
  };
  if (outcome.data !== null && !fits(outcome.data)) {
    // A name such as that of a certificate check holds what looks like an identifier. Hidden, it
    // is no name any more. Then that entry is left out of its list, and not the whole answer.
    const data = clean.hidden > 0 ? withoutHidden(outcome.data) : null;
    if (isMutation(tool.descriptor.risk) || data === null || !fits(data))
      return stop(lost("malformed_output"), answer);
    outcome = shortened(outcome, data);
  }
  return { outcome, rule: null, ...seen };
}

/** Why the host stopped a call, or `null` if it did not. No known reason means a cancel. */
function abortRule({
  aborted,
  reason,
}: Pick<AbortSignal, "aborted"> & { reason: unknown }): Rule | null {
  if (!aborted) return null;
  if (reason === "deadline_exceeded" || reason === "shutting_down") return reason;
  return "cancelled";
}

/** Waits for `run`, but not past an abort, in case what runs ignores its signal. */
async function untilAborted<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      reject(new Error("aborted"));
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    return await Promise.race([aborted, run()]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Everything but the data, which the tool's own schema covers. */
const checkAnswer = compileSchema<Outcome<unknown>>(
  outcomeSchema({ type: "object", additionalProperties: true }),
  "malformed_response",
);

/** The same answer with less data, which says so. */
function shortened(outcome: Outcome<unknown>, data: unknown): Outcome<unknown> {
  const { provenance, nextCursor } = outcome;
  const { coverage } = provenance;
  const missing = [...new Set([...coverage.missing, "entries: identifier_in_name"])];
  const less = { ...provenance, coverage: { ...coverage, complete: false, missing } };
  return partial(data, less, outcome.error?.reason ?? "left_out", nextCursor);
}

/** Long enough for a kind with the alias of a resource and that of its scope. */
const NAME = "(?!.*//)[\\w./-]{1,160}";
/** A rule, a place, a place with a rule, or an HTTP status with the provider's code numbers. */
const NAMED = new RegExp(
  `^(?:${NAME}(?:: ${NAME})?|status \\d{3}(?:, provider codes[ \\d]{1,60})?)$`,
);
const PLACE = new RegExp(`^(${NAME}): `);

/**
 * Reasons and missing parts are names. Nobody can tell a harmless sentence from an instruction
 * by its form, so a sentence never reaches a model, wherever it came from.
 */
function plainly(outcome: Outcome<unknown>): Outcome<unknown> {
  const { error, provenance } = outcome;
  const { coverage } = provenance;
  const missing = coverage.missing.map((part) =>
    NAMED.test(part) ? part : (PLACE.exec(part)?.[1] ?? "withheld"),
  );
  const reason = error && (NAMED.test(error.reason) ? error.reason : "withheld");
  return {
    ...outcome,
    error: error && { ...error, reason },
    provenance: { ...provenance, coverage: { ...coverage, missing } },
  } as Outcome<unknown>;
}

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
