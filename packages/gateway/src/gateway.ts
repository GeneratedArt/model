import { CLASSIFICATIONS } from "@generatedart/contracts";
import { type Clock, systemClock } from "./clock.ts";
import { chatUpperBound, tokenUpperBound } from "./context.ts";
import { AdapterError, type Attempt, GatewayError } from "./errors.ts";
import { type Candidate, selectCandidates } from "./routing.ts";
import { Slots, untilAborted } from "./slots.ts";
import { ToolRegistry } from "./tools.ts";
import {
  type ChatCall,
  type GatewayEvent,
  type GatewayRequest,
  type GatewayResult,
  type ModelAdapter,
  type ModelDescriptor,
  type OperationOutput,
  type PolicyPort,
  type ProposedCall,
  type RoutePolicy,
  ROUTES,
  type Timing,
  type ToolDefinition,
  type Usage,
} from "./types.ts";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const UNKNOWN_USAGE: Usage = { inputTokens: null, outputTokens: null };

export const denyAll: PolicyPort = () => ({
  allow: false,
  reason: "no_policy_configured",
  policyVersion: "none",
});

export interface GatewayOptions {
  readonly models: readonly ModelDescriptor[];
  readonly adapters: readonly ModelAdapter[];
  readonly routes: readonly RoutePolicy[];
  readonly tools?: readonly ToolDefinition[];
  /** Denies everything when omitted. */
  readonly policy?: PolicyPort;
  /** Hosted adapters are refused unless this is set, and then still need policy approval. */
  readonly hosted?: "disabled" | "enabled";
  /** Requests waiting per adapter before new ones are refused. */
  readonly maxQueue?: number;
  readonly clock?: Clock;
  readonly today?: () => string;
  readonly onEvent?: (event: GatewayEvent) => void;
}

interface Output {
  readonly output: OperationOutput;
  readonly usage: Usage;
  readonly firstTokenMs: number | null;
}

const isCount = (value: number) => Number.isSafeInteger(value) && value > 0;

function uniqueById<T extends { readonly id: string }>(items: readonly T[], what: string) {
  const map = new Map(items.map((item) => [item.id, item]));
  if (map.size !== items.length) throw new Error(`${what} identifiers must be unique`);
  return map;
}

function requireValid(request: GatewayRequest): void {
  const { input, budget, sampling } = request;
  const bad = (reason: string): never => {
    throw new GatewayError("invalid_request", reason);
  };
  if (!ROUTES.includes(request.route)) bad("unknown_route");
  if (!CLASSIFICATIONS.includes(request.classification)) bad("unknown_classification");
  if (!isCount(request.contextLimit)) bad("context_limit");
  // Timers take a signed 32-bit delay and fire immediately beyond it.
  if (!(request.deadlineMs > 0 && request.deadlineMs <= 0x7fffffff)) bad("deadline");
  if (!isCount(budget.maxOutputTokens)) bad("output_budget");
  if (!isCount(budget.maxAttempts) || budget.maxAttempts > 10) bad("attempt_budget");
  if (sampling?.temperature !== undefined && !(sampling.temperature >= 0)) bad("temperature");
  if (sampling?.seed !== undefined && !Number.isSafeInteger(sampling.seed)) bad("seed");
  switch (input.operation) {
    case "embed":
      if (input.inputs.length === 0) bad("empty_input");
      break;
    case "rerank":
      if (input.documents.length === 0) bad("empty_input");
      break;
    case "generate":
    case "propose_tool":
    case "inspect_image":
      if (input.messages.length === 0) bad("empty_input");
      if (input.operation === "propose_tool" && input.tools.length === 0) bad("no_tools");
      if (input.operation === "inspect_image") {
        if (input.images.length === 0) bad("no_images");
        for (const { bytes, mediaType } of input.images) {
          if (bytes.length > MAX_IMAGE_BYTES) bad("image_too_large");
          const magic = mediaType === "image/png" ? [0x89, 0x50, 0x4e, 0x47] : [0xff, 0xd8, 0xff];
          if (!magic.every((byte, i) => bytes[i] === byte)) bad("image_type_mismatch");
        }
      }
      break;
    default:
      bad("unknown_operation");
  }
}

function fromAdapter(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof AdapterError) {
    switch (error.kind) {
      case "unavailable":
        return new GatewayError("model_unavailable", "runtime_unavailable");
      case "transient":
        return new GatewayError("adapter_failure", "transient");
      case "interrupted":
        return new GatewayError("stream_interrupted", "stream_ended_early");
      case "malformed":
        return new GatewayError("malformed_response", "runtime_response_invalid");
      case "rejected":
        return new GatewayError("adapter_failure", "runtime_rejected_request");
    }
  }
  return new GatewayError("adapter_failure", "unexpected_fault");
}

function isRetryable(error: GatewayError): boolean {
  return (
    error.code === "stream_interrupted" ||
    error.code === "model_unavailable" ||
    (error.code === "adapter_failure" && error.reason === "transient")
  );
}

/**
 * Runs one request on one explicitly routed model. Model output is untrusted: tool calls are
 * validated and returned as proposals, never executed.
 */
export class Gateway {
  readonly #models: ReadonlyMap<string, ModelDescriptor>;
  readonly #adapters: ReadonlyMap<string, ModelAdapter>;
  readonly #routes: ReadonlyMap<string, RoutePolicy>;
  readonly #tools: ToolRegistry;
  readonly #slots: ReadonlyMap<string, Slots>;
  readonly #policy: PolicyPort;
  readonly #hosted: boolean;
  readonly #clock: Clock;
  readonly #today: () => string;
  readonly #onEvent: (event: GatewayEvent) => void;

  constructor(options: GatewayOptions) {
    this.#models = uniqueById(options.models, "model");
    this.#adapters = uniqueById(options.adapters, "adapter");
    this.#routes = new Map(options.routes.map((route) => [route.route, route]));
    if (this.#routes.size !== options.routes.length) throw new Error("a route is defined twice");
    this.#tools = new ToolRegistry(options.tools ?? []);
    this.#slots = new Map(
      options.adapters.map((a) => [a.id, new Slots(a.concurrency, options.maxQueue ?? 16)]),
    );
    this.#policy = options.policy ?? denyAll;
    this.#hosted = options.hosted === "enabled";
    this.#clock = options.clock ?? systemClock;
    this.#today = options.today ?? (() => new Date().toISOString());
    this.#onEvent = options.onEvent ?? (() => undefined);
  }

  /** Returns the complete result. A failed attempt leaves no partial output behind. */
  run(request: GatewayRequest, signal?: AbortSignal): Promise<GatewayResult> {
    return this.#execute(request, signal, null);
  }

  /**
   * Passes text to `onText` as it arrives and resolves with the complete result. Once any
   * text has been passed on, a failure is final: a retry could contradict what was shown.
   */
  stream(
    request: GatewayRequest,
    onText: (text: string) => void,
    signal?: AbortSignal,
  ): Promise<GatewayResult> {
    return this.#execute(request, signal, onText);
  }

  async #execute(
    request: GatewayRequest,
    outer: AbortSignal | undefined,
    onText: ((text: string) => void) | null,
  ): Promise<GatewayResult> {
    const started = this.#clock.now();
    const attempts: Attempt[] = [];
    const meter = { busyMs: 0 };
    let last: Candidate | null = null;
    const controller = new AbortController();
    const cancel = () => {
      controller.abort(new GatewayError("cancelled", "cancelled_by_caller"));
    };
    let stopTimer: () => void = () => undefined;

    const emit = (
      outcome: GatewayEvent["outcome"],
      reason: string | null,
      result: GatewayResult | null,
    ) => {
      const event: GatewayEvent = {
        outcome,
        reason,
        route: request.route,
        operation: request.input.operation,
        classification: request.classification,
        modelId: last?.model.id ?? null,
        modelRevision: last?.model.revision ?? null,
        adapterId: last?.adapter.id ?? null,
        evidenceClass: last === null ? null : last.adapter.synthetic ? "synthetic" : "observed",
        refused: result?.output.kind === "text" && result.output.finish === "refusal",
        usage: result?.usage ?? UNKNOWN_USAGE,
        timing: result?.timing ?? null,
        totalMs: this.#clock.now() - started,
        busyMs: meter.busyMs,
        attempts: attempts.length,
      };
      try {
        this.#onEvent(event);
      } catch {
        // An observer's failure never changes a result.
      }
    };

    try {
      requireValid(request);
      if (outer?.aborted === true) cancel();
      else outer?.addEventListener("abort", cancel, { once: true });
      stopTimer = this.#clock.after(request.deadlineMs, () => {
        controller.abort(new GatewayError("deadline_exceeded", "deadline"));
      });
      const { signal } = controller;
      signal.throwIfAborted();

      const tools = this.#authorizeTools(request);
      const { candidates, rejections, policyDenied } = selectCandidates(request, {
        routes: this.#routes,
        models: this.#models,
        adapters: this.#adapters,
        policy: this.#policy,
        hostedEnabled: this.#hosted,
        today: this.#today(),
      });
      if (candidates.length === 0) {
        throw policyDenied
          ? new GatewayError("policy_denied", "no_permitted_model", rejections)
          : new GatewayError("no_route", "no_eligible_model", rejections);
      }

      const fallback = this.#routes.get(request.route)?.fallback === true;
      for (let index = 0; ;) {
        const candidate = candidates[index];
        if (candidate === undefined) throw new GatewayError("no_route", "no_eligible_model");
        last = candidate;
        const progress = { shown: false };
        try {
          const result = await this.#attempt(
            request,
            candidate,
            tools,
            signal,
            started,
            meter,
            (text) => {
              if (onText === null) return;
              progress.shown = true;
              onText(text);
            },
          );
          attempts.push({ modelId: candidate.model.id, outcome: "ok" });
          const complete = { ...result, attempts };
          emit("ok", null, complete);
          return complete;
        } catch (caught) {
          // Once cancelled, whatever the adapter threw is a consequence of that.
          const error = fromAdapter(signal.aborted ? signal.reason : caught);
          attempts.push({ modelId: candidate.model.id, outcome: error.code });
          const more = index + 1 < candidates.length;
          // A prompt too long for one listed model may fit the next. Nothing has run yet.
          if (error.code === "context_overflow" && more) {
            index++;
            continue;
          }
          const spent = attempts.filter((a) => a.outcome !== "context_overflow").length;
          if (progress.shown || !isRetryable(error) || spent >= request.budget.maxAttempts)
            throw error;
          if (error.code === "model_unavailable" && fallback && more) index++;
        }
      }
    } catch (caught) {
      const error = fromAdapter(caught);
      error.attempts = attempts;
      emit(error.code, error.reason, null);
      throw error;
    } finally {
      stopTimer();
      outer?.removeEventListener("abort", cancel);
    }
  }

  #authorizeTools(request: GatewayRequest): ToolDefinition[] {
    if (request.input.operation !== "propose_tool") return [];
    return request.input.tools.map((name) => {
      const definition = this.#tools.get(name);
      const decision = this.#policy({
        principal: request.principal,
        operation: "tool.propose",
        resource: `tool:${name}`,
        project: request.project,
        classification: request.classification,
        purpose: request.purpose,
      });
      if (!decision.allow) throw new GatewayError("policy_denied", decision.reason);
      return definition;
    });
  }

  async #attempt(
    request: GatewayRequest,
    { model, adapter, policyVersion }: Candidate,
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
    started: number,
    meter: { busyMs: number },
    onText: (text: string) => void,
  ): Promise<Omit<GatewayResult, "attempts">> {
    const slots = this.#slots.get(adapter.id);
    if (slots === undefined) throw new GatewayError("no_route", "no_eligible_model");
    const queued = this.#clock.now();
    const release = await slots.acquire(signal);
    const acquired = this.#clock.now();
    // Stops the runtime's work when this attempt ends for any reason.
    const work = new AbortController();
    const linked = AbortSignal.any([signal, work.signal]);
    try {
      const queueMs = acquired - queued;
      const { input } = request;
      const call: ChatCall | null =
        input.operation === "embed" || input.operation === "rerank"
          ? null
          : {
              model,
              messages: input.messages,
              images: input.operation === "inspect_image" ? input.images : [],
              tools,
              maxOutputTokens: request.budget.maxOutputTokens,
              temperature: request.sampling?.temperature ?? null,
              seed: request.sampling?.seed ?? null,
            };
      const promptTokens = await this.#requireContext(request, model, adapter, call, linked);
      const dispatched = this.#clock.now();
      const output =
        call === null
          ? await untilAborted(this.#vectors(input, model, adapter, linked), signal)
          : await this.#chat(call, adapter, signal, linked, dispatched, onText);
      const ended = this.#clock.now();
      const timing: Timing = {
        queueMs,
        firstTokenMs: output.firstTokenMs,
        runMs: ended - dispatched,
        totalMs: ended - started,
      };
      return {
        model: {
          id: model.id,
          revision: model.revision,
          weightsDigest: model.weightsDigest,
          tokenizer: model.tokenizer,
          quantization: model.quantization,
        },
        output: output.output,
        usage: output.usage,
        promptTokens,
        timing,
        evidenceClass: adapter.synthetic ? "synthetic" : "observed",
        policyVersion,
      };
    } finally {
      meter.busyMs += this.#clock.now() - acquired;
      work.abort();
      release();
    }
  }

  /** Runtimes may truncate an oversized prompt without saying so. This refuses it instead. */
  async #requireContext(
    request: GatewayRequest,
    model: ModelDescriptor,
    adapter: ModelAdapter,
    call: ChatCall | null,
    signal: AbortSignal,
  ): Promise<GatewayResult["promptTokens"]> {
    const limit = Math.min(request.contextLimit, model.contextTokens);
    const { input } = request;
    if (call === null) {
      // Each input, or each query and document pair, is encoded separately.
      const units =
        input.operation === "embed"
          ? input.inputs.map((content) => [{ content }])
          : input.operation === "rerank"
            ? input.documents.map((content) => [{ content: input.query }, { content }])
            : [];
      const count = Math.max(...units.map(tokenUpperBound));
      if (count > limit) throw new GatewayError("context_overflow", "input_too_long");
      return { count, method: "upper_bound" };
    }
    const exact = await untilAborted(adapter.countTokens(call, signal), signal);
    let count: number;
    if (exact !== null) {
      if (!isCount(exact)) throw new AdapterError("malformed", "token count");
      count = exact;
    } else {
      if (call.images.length > 0 && model.imageTokens === null) {
        throw new GatewayError("context_overflow", "image_tokens_unknown");
      }
      count = chatUpperBound(call) + call.images.length * (model.imageTokens ?? 0);
    }
    if (count + call.maxOutputTokens > limit) {
      throw new GatewayError("context_overflow", "prompt_and_reserved_output_exceed_limit");
    }
    return { count, method: exact === null ? "upper_bound" : "exact" };
  }

  async #vectors(
    input: GatewayRequest["input"],
    model: ModelDescriptor,
    adapter: ModelAdapter,
    signal: AbortSignal,
  ): Promise<Output> {
    if (input.operation === "embed") {
      const { vectors, usage } = await adapter.embed(model, input.inputs, signal);
      const size = vectors[0]?.length ?? 0;
      if (
        vectors.length !== input.inputs.length ||
        size === 0 ||
        vectors.some((v) => v.length !== size || !v.every(Number.isFinite))
      ) {
        throw new AdapterError("malformed", "embedding shape");
      }
      return { output: { kind: "embeddings", vectors }, usage, firstTokenMs: null };
    }
    if (input.operation !== "rerank") throw new AdapterError("rejected", "operation");
    const { scores, usage } = await adapter.rerank(model, input.query, input.documents, signal);
    if (scores.length !== input.documents.length || !scores.every(Number.isFinite)) {
      throw new AdapterError("malformed", "score shape");
    }
    return { output: { kind: "scores", scores }, usage, firstTokenMs: null };
  }

  async #chat(
    call: ChatCall,
    adapter: ModelAdapter,
    signal: AbortSignal,
    linked: AbortSignal,
    dispatched: number,
    onText: (text: string) => void,
  ): Promise<Output> {
    const events = adapter.chat(call, linked)[Symbol.asyncIterator]();
    const offered = call.tools.map((tool) => tool.name);
    const proposedCalls: ProposedCall[] = [];
    let text = "";
    let bytes = 0;
    let usage = UNKNOWN_USAGE;
    let firstTokenMs: number | null = null;
    let finish: "stop" | "length" | "refusal" | null = null;
    for (;;) {
      const next = await untilAborted(events.next(), signal);
      if (next.done === true) break;
      const event = next.value;
      if (finish !== null && event.type !== "usage") {
        throw new AdapterError("malformed", "output after the end");
      }
      if (event.type !== "usage" && event.type !== "done") {
        firstTokenMs ??= this.#clock.now() - dispatched;
      }
      switch (event.type) {
        case "text":
          bytes += Buffer.byteLength(event.text);
          if (bytes > MAX_OUTPUT_BYTES) throw new GatewayError("output_limit", "output_bytes");
          text += event.text;
          onText(event.text);
          break;
        case "tool_call":
          proposedCalls.push(this.#tools.check(offered, event.name, event.argumentsJson));
          break;
        case "usage":
          usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
          break;
        case "done":
          finish = event.finish;
          break;
        case "progress":
          break;
      }
    }
    if (finish === null) throw new AdapterError("interrupted", "no end marker");
    if (usage.outputTokens !== null && usage.outputTokens > call.maxOutputTokens) {
      throw new GatewayError("output_limit", "output_tokens");
    }
    return { output: { kind: "text", text, finish, proposedCalls }, usage, firstTokenMs };
  }
}
