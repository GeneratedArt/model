import { type Clock, systemClock } from "./clock.ts";
import { chatUpperBound, tokenUpperBound } from "./context.ts";
import { isUsable } from "./descriptor.ts";
import { AdapterError, type Attempt, GatewayError } from "./errors.ts";
import { isCount, readRequest, requireValid } from "./request.ts";
import { type Candidate, permits, selectCandidates } from "./routing.ts";
import { Slots, untilAborted } from "./slots.ts";
import { ToolRegistry } from "./tools.ts";
import {
  type AdapterEvent,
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
  type Timing,
  type ToolDefinition,
  type Usage,
} from "./types.ts";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const HOSTING: readonly unknown[] = ["in_process", "loopback", "hosted"];
/** How long a finished answer waits for trailing usage before it is returned without it. */
const USAGE_GRACE_MS = 1000;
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

/** Calls back without letting a late rejection escape. Type checks allow async callbacks. */
function notify(callback: () => unknown, onRejection: () => void): void {
  const returned = callback();
  if (returned instanceof Promise) returned.catch(onRejection);
}

function requireUsage({ inputTokens, outputTokens }: Usage): Usage {
  for (const tokens of [inputTokens, outputTokens]) {
    if (tokens !== null && !(Number.isSafeInteger(tokens) && tokens >= 0)) {
      throw new AdapterError("malformed", "usage");
    }
  }
  return { inputTokens, outputTokens };
}

/** Counts only grow during a request, so a later report that is empty or smaller is no news. */
function larger(a: Usage, b: Usage): Usage {
  const max = (x: number | null, y: number | null) =>
    x === null || y === null ? (x ?? y) : Math.max(x, y);
  return {
    inputTokens: max(a.inputTokens, b.inputTokens),
    outputTokens: max(a.outputTokens, b.outputTokens),
  };
}

/**
 * What a runtime reported, without a zero that its own result contradicts. A prompt always has
 * tokens, and so does any text or tool call. Such a zero means the runtime did not measure.
 */
function measured({ output, usage }: Output): Usage {
  const { inputTokens, outputTokens } = requireUsage(usage);
  const wrote = output.kind === "text" && (output.text !== "" || output.proposedCalls.length > 0);
  return {
    inputTokens: inputTokens === 0 ? null : inputTokens,
    outputTokens: outputTokens === 0 && wrote ? null : outputTokens,
  };
}

interface Meter {
  busyMs: number;
  /** For the attempt that is running. */
  reportedTokens: number | null;
}

function reported({ inputTokens, outputTokens }: Usage): number | null {
  // A prompt always has tokens, so a sum of zero was not measured.
  return (inputTokens ?? 0) + (outputTokens ?? 0) || null;
}

function requireSize(bytes: number): void {
  if (bytes > MAX_OUTPUT_BYTES) throw new GatewayError("output_limit", "output_bytes");
}

function uniqueById<T extends { readonly id: string }>(items: readonly T[], what: string) {
  const map = new Map(items.map((item) => [item.id, item]));
  if (map.size !== items.length) throw new Error(`${what} identifiers must be unique`);
  return map;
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
    for (const { id, concurrency, hosting } of options.adapters) {
      if (!isCount(concurrency)) throw new Error(`adapter ${id} has no usable concurrency`);
      if (!HOSTING.includes(hosting)) throw new Error(`adapter ${id} has unknown hosting`);
    }
    options.models.forEach((model, index) => {
      if (!isUsable(model)) throw new Error(`model descriptor ${index} is not valid`);
    });
    const maxQueue = options.maxQueue ?? 16;
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 0) throw new Error("maxQueue is not usable");
    this.#models = uniqueById(options.models, "model");
    this.#adapters = uniqueById(options.adapters, "adapter");
    this.#routes = new Map(options.routes.map((route) => [route.route, route]));
    if (this.#routes.size !== options.routes.length) throw new Error("a route is defined twice");
    this.#tools = new ToolRegistry(options.tools ?? []);
    this.#slots = new Map(options.adapters.map((a) => [a.id, new Slots(a.concurrency, maxQueue)]));
    this.#policy = options.policy ?? denyAll;
    this.#hosted = options.hosted === "enabled";
    this.#clock = options.clock ?? systemClock;
    this.#today = options.today ?? (() => new Date().toISOString());
    this.#onEvent = options.onEvent ?? (() => undefined);
  }

  /** Whether any adapter is synthetic, which is known even when every request fails. */
  get synthetic(): boolean {
    return [...this.#adapters.values()].some((adapter) => adapter.synthetic);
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
    input: GatewayRequest,
    outer: AbortSignal | undefined,
    onText: ((text: string) => void) | null,
  ): Promise<GatewayResult> {
    const request = readRequest(input);
    const started = this.#clock.now();
    const attempts: Attempt[] = [];
    const meter: Meter & { unmeasured: boolean } = {
      busyMs: 0,
      unmeasured: false,
      reportedTokens: null,
    };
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
        usage: meter.unmeasured ? UNKNOWN_USAGE : (result?.usage ?? UNKNOWN_USAGE),
        timing: result?.timing ?? null,
        totalMs: this.#clock.now() - started,
        busyMs: meter.busyMs,
        attempts: attempts.length,
      };
      try {
        notify(this.#onEvent.bind(null, event), () => undefined);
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
      const { candidates, rejections, policyDenied } = this.#select(request);
      // Timers wait while a busy adapter keeps the event loop, so the clock is also read.
      const checkTime = () => {
        if (this.#clock.now() - started > request.deadlineMs) {
          controller.abort(new GatewayError("deadline_exceeded", "deadline"));
        }
        signal.throwIfAborted();
      };
      if (candidates.length === 0) {
        throw policyDenied
          ? new GatewayError("policy_denied", "no_permitted_model", rejections)
          : new GatewayError("no_route", "no_eligible_model", rejections);
      }

      for (let index = 0; ;) {
        const candidate = candidates[index];
        if (candidate === undefined) throw new GatewayError("no_route", "no_eligible_model");
        last = candidate;
        const progress = { shown: false };
        meter.reportedTokens = null;
        try {
          const result = await this.#attempt(
            request,
            candidate,
            tools,
            signal,
            started,
            meter,
            attempts.length > 0,
            checkTime,
            (text) => {
              if (onText === null) return;
              progress.shown = true;
              notify(onText.bind(null, text), () => {
                controller.abort(new GatewayError("cancelled", "stream_consumer_failed"));
              });
            },
          );
          checkTime();
          attempts.push({
            modelId: candidate.model.id,
            outcome: "ok",
            reportedTokens: meter.reportedTokens,
          });
          const complete = { ...result, attempts, rejections };
          emit("ok", null, complete);
          return complete;
        } catch (caught) {
          // Once cancelled, whatever the adapter threw is a consequence of that.
          const error = fromAdapter(signal.aborted ? signal.reason : caught);
          if (caught instanceof AdapterError && caught.usage !== null) {
            const { inputTokens, outputTokens } = caught.usage;
            meter.reportedTokens ??= reported({
              inputTokens: isCount(inputTokens) ? inputTokens : null,
              outputTokens: isCount(outputTokens) ? outputTokens : null,
            });
          }
          attempts.push({
            modelId: candidate.model.id,
            outcome: error.code,
            reportedTokens: meter.reportedTokens,
          });
          const more = index + 1 < candidates.length;
          // The next listed model may take a longer prompt, or still be permitted. Nothing has
          // run yet. Without fallback there is only one candidate.
          if ((error.code === "context_overflow" || error.reason === "permission_ended") && more) {
            index++;
            continue;
          }
          // It may have used tokens before it failed, so the final attempt's use is not the total.
          meter.unmeasured = true;
          const spent = attempts.filter(
            (a) => a.outcome !== "context_overflow" && a.outcome !== "policy_denied",
          ).length;
          if (progress.shown || !isRetryable(error) || spent >= request.budget.maxAttempts)
            throw error;
          if (error.code === "model_unavailable" && more) index++;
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

  #select(request: GatewayRequest) {
    return selectCandidates(request, {
      routes: this.#routes,
      models: this.#models,
      adapters: this.#adapters,
      policy: this.#policy,
      hostedEnabled: this.#hosted,
      today: this.#today(),
    });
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
      if (!permits(decision)) throw new GatewayError("policy_denied", decision.reason);
      return definition;
    });
  }

  async #attempt(
    request: GatewayRequest,
    { model, adapter, policyVersion: selectedUnder }: Candidate,
    tools: readonly ToolDefinition[],
    signal: AbortSignal,
    started: number,
    meter: Meter,
    repeated: boolean,
    checkTime: () => void,
    onText: (text: string) => void,
  ): Promise<Omit<GatewayResult, "attempts" | "rejections">> {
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
      let policyVersion = selectedUnder;
      if (queueMs > 0 || repeated) {
        // Rights or policy may have changed while this waited or an earlier attempt ran.
        this.#authorizeTools(request);
        const still = this.#select(request).candidates.find((c) => c.model === model);
        if (still === undefined) {
          throw new GatewayError("policy_denied", "permission_ended");
        }
        ({ policyVersion } = still);
      }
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
          : await this.#chat(call, adapter, signal, linked, dispatched, meter, checkTime, onText);
      meter.reportedTokens = reported(output.usage);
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
        runtime: adapter.runtime,
        output: output.output,
        usage: measured(output),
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
      const count = units.reduce((most, unit) => Math.max(most, tokenUpperBound(unit)), 0);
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
      requireUsage(usage);
      const size = vectors[0]?.length ?? 0;
      if (
        vectors.length !== input.inputs.length ||
        size === 0 ||
        vectors.some((v) => v.length !== size || !v.every(Number.isFinite))
      ) {
        throw new AdapterError("malformed", "embedding shape", usage);
      }
      return { output: { kind: "embeddings", vectors }, usage, firstTokenMs: null };
    }
    if (input.operation !== "rerank") throw new AdapterError("rejected", "operation");
    const { scores, usage } = await adapter.rerank(model, input.query, input.documents, signal);
    requireUsage(usage);
    if (scores.length !== input.documents.length || !scores.every(Number.isFinite)) {
      throw new AdapterError("malformed", "score shape", usage);
    }
    return { output: { kind: "scores", scores }, usage, firstTokenMs: null };
  }

  async #chat(
    call: ChatCall,
    adapter: ModelAdapter,
    signal: AbortSignal,
    linked: AbortSignal,
    dispatched: number,
    meter: Meter,
    checkTime: () => void,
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
    // Ends the wait when a runtime finishes its answer and then holds the connection open.
    const grace: { stop?: () => void; ended?: Promise<IteratorResult<AdapterEvent>> } = {};
    for (;;) {
      const pending: Promise<IteratorResult<AdapterEvent>> = events.next();
      const next = await untilAborted(
        grace.ended === undefined ? pending : Promise.race([pending, grace.ended]),
        signal,
      );
      checkTime();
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
          requireSize(bytes);
          text += event.text;
          onText(event.text);
          break;
        case "tool_call":
          bytes += Buffer.byteLength(event.name) + Buffer.byteLength(event.argumentsJson);
          requireSize(bytes);
          proposedCalls.push(this.#tools.check(offered, event.name, event.argumentsJson));
          break;
        case "usage":
          usage = larger(usage, requireUsage(event));
          meter.reportedTokens = reported(usage);
          break;
        case "done":
          finish = event.finish;
          grace.ended = new Promise((resolve) => {
            grace.stop = this.#clock.after(USAGE_GRACE_MS, () => {
              resolve({ done: true, value: undefined });
            });
          });
          break;
        case "progress":
          break;
      }
    }
    grace.stop?.();
    if (finish === null) throw new AdapterError("interrupted", "no end marker");
    if (usage.outputTokens !== null && usage.outputTokens > call.maxOutputTokens) {
      throw new GatewayError("output_limit", "output_tokens");
    }
    return { output: { kind: "text", text, finish, proposedCalls }, usage, firstTokenMs };
  }
}
