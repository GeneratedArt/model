import { randomInt } from "node:crypto";
import { sha256 } from "@generatedart/contracts";
import {
  type Clock,
  type Gateway,
  GatewayError,
  type GatewayErrorCode,
  type GatewayRequest,
  type GatewayResult,
  systemClock,
} from "@generatedart/gateway";
import { type Percentiles, percentiles } from "@generatedart/telemetry";
import type { MemoryProbe, MemoryReading } from "./host.ts";
import { type BlockReason, type Cell, cellId, type PlannedCell } from "./matrix.ts";
import { type BenchTask, makeTask, scalesWithContext } from "./workload.ts";

export const WARMUPS = 3;
export const MEASURED = 20;
const MEMORY_INTERVAL_MS = 250;
/** Longer than an unload should take. After it, the next cell cannot count on a free machine. */
const CLOSE_LIMIT_MS = 30_000;
/** A prompt must reach this share of its target size, or the cell is not about that context. */
const MIN_FILL = 0.75;

/** One measured request. Contains no prompt or output. */
export interface Row {
  readonly index: number;
  readonly outcome: "ok" | GatewayErrorCode;
  readonly queueMs: number | null;
  readonly firstTokenMs: number | null;
  readonly runMs: number | null;
  /** From sending to the end, queueing included. */
  readonly totalMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Null when the workload does not call tools. */
  readonly validToolCall: boolean | null;
  readonly accepted: boolean;
  readonly structuredOutputValid?: boolean;
  readonly nativeTiming?: NativeTiming;
}

export interface NativeTiming {
  /** Includes runtime startup and prompt evaluation if the worker has no separate phase clocks. */
  readonly firstTokenMs: number | null;
  readonly elapsedMs: number;
}

export interface Rate {
  readonly hits: number;
  readonly total: number;
  /** 95% Wilson interval. */
  readonly low: number;
  readonly high: number;
}

/** Over all measured requests. A failure counts as never finishing, so it can make a rank null. */
export interface Latency {
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface CellSummary {
  /** Time to start or connect to the runtime, model loading included if it loads then. */
  readonly openMs: number;
  /** The first measured request. In a cold cell it is the only one that meets a cold runtime. */
  readonly firstRequestMs: number | null;
  /** The shortest prompt as the runtime counted it. Null if any successful request had no count. */
  readonly minInputTokens: number | null;
  readonly wallMs: number;
  readonly failures: number;
  /** Successful requests only, like the two rates below. */
  readonly firstTokenMs: Percentiles | null;
  readonly latencyMs: Latency;
  /** Prompt tokens over time to first token, so transport is included. */
  readonly prefillTokensPerSecond: Percentiles | null;
  readonly decodeTokensPerSecond: Percentiles | null;
  /** Failures count against both rates. */
  readonly validToolCalls: Rate | null;
  readonly accepted: Rate;
  /** Null when the run was too short for the clock to time. */
  readonly acceptedPerHour: number | null;
  readonly memory: MemorySummary | null;
}

/** Kinds are not comparable: unified memory is shared with the display and every program. */
export type MemoryKind = "unified" | "discrete" | "system";

/** From before the runtime started to after the last request. */
export interface MemorySummary {
  readonly kind: MemoryKind;
  readonly peakUsedBytes: number;
  readonly minAvailableBytes: number;
  /** Sum over devices. */
  readonly peakVramBytes: number | null;
  /** On the fullest device, because memory free on another one does not help. */
  readonly minAvailableVramBytes: number | null;
  readonly swapGrowthBytes: number | null;
  readonly peakSwapUsedBytes?: number | null;
}

export type StopReason =
  | "memory_floor"
  /** Available memory could not be read, so nothing would have enforced the floor. */
  | "memory_unreadable"
  | "runtime_not_started"
  | "runtime_lost"
  /** The last requests timed out. A slow model and a hung runtime look the same from here. */
  | "unresponsive"
  | "warmup_failed"
  | "cancelled"
  /** A request was refused before any model ran, so the cell says nothing about the model. */
  | "misconfigured"
  /** The model or runtime that answered is not the planned one. */
  | "wrong_model";

export type CellResult = {
  readonly cell: Cell;
  readonly processPerRequest?: { readonly warmups: readonly Row[] };
} & (
  | { readonly status: "blocked"; readonly reasons: readonly BlockReason[] }
  /** Partial rows are kept as evidence and never summarized. */
  | {
      readonly status: "stopped";
      readonly machine: string;
      readonly evidenceClass: "synthetic" | "observed";
      readonly reason: StopReason;
      /** Reproduces the prompts. */
      readonly seed: number;
      readonly rows: readonly Row[];
      /** False unless the runtime is known to be down. It may then disturb the next cell. */
      readonly closed: boolean;
    }
  | {
      readonly status: "complete";
      readonly machine: string;
      readonly evidenceClass: "synthetic" | "observed";
      /**
       * What the operator registered for the model that answered. The runtime confirmed only
       * its name, so the revision and weights digest are declared and not verified. Null when
       * no request succeeded.
       */
      readonly declaredModel: GatewayResult["model"] | null;
      readonly runtimeVersion: string | null;
      /** Reproduces the prompts. */
      readonly seed: number;
      readonly rows: readonly Row[];
      readonly summary: CellSummary;
      readonly closed: boolean;
    }
);

/** A cell that was not blocked. */
type Ran = Exclude<CellResult, { status: "blocked" }>;

export interface Session {
  readonly gateway: Gateway;
  readonly runtimeVersion: string | null;
  /** Average bytes per token for this tokenizer, used only to size prompts. */
  readonly bytesPerToken: number;
  /** Consumes the matching supervisor observation for a successful, sequential request. */
  takeNativeTiming?(result: GatewayResult): NativeTiming | null;
  close(): Promise<void>;
}

export interface RunOptions {
  /** What the caller says it is running. A synthetic gateway overrides `observed`. */
  readonly evidenceClass: "synthetic" | "observed";
  /** The operator's name for this machine. Results from different machines are never compared. */
  readonly machine: string;
  /** Starts or connects to the runtime. For a cold cell it must be a fresh start. */
  readonly open: (cell: Cell) => Promise<Session>;
  readonly memory: MemoryProbe;
  /** Stop a cell when available memory falls below this or cannot be read. Zero turns it off. */
  readonly memoryFloorBytes: number;
  readonly deadlineMs?: number;
  readonly maxOutputTokens?: number;
  readonly clock?: Clock;
  /** Random by default, so that a runtime that stays up cannot reuse an earlier run. */
  readonly seed?: number;
  /** An independently evaluated workload with fixed fixture and scorer identity. */
  readonly workload?: (route: Cell["route"], seed: number, promptBytes: number) => BenchTask;
  /** An operator-approved identity shared across all arms of a precision trial. */
  readonly matchedPromptKey?: string;
  readonly expectedTokenizer?: string;
  readonly signal?: AbortSignal;
  /** Three host-cache warmups followed by cold-process requests. No extra health probe. */
  readonly processPerRequest?: true;
  readonly requestScope?: Pick<GatewayRequest, "project" | "purpose" | "sampling">;
}

/** Whether the runtime shut down in time. It may fail in any way, or never answer. */
function closes(session: Session, clock: Clock): Promise<boolean> {
  return new Promise((resolve) => {
    const cancel = clock.after(CLOSE_LIMIT_MS, () => {
      resolve(false);
    });
    const settle = (closed: boolean) => {
      cancel();
      resolve(closed);
    };
    (async () => session.close())().then(
      () => {
        settle(true);
      },
      () => {
        settle(false);
      },
    );
  });
}

export function wilson(hits: number, total: number): Rate {
  if (total === 0) return { hits, total, low: 0, high: 1 };
  const z = 1.959963984540054;
  const p = hits / total;
  const scale = 1 + z ** 2 / total;
  const centre = p + z ** 2 / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p)) / total + z ** 2 / (4 * total ** 2));
  return {
    hits,
    total,
    low: Math.max(0, (centre - spread) / scale),
    high: Math.min(1, (centre + spread) / scale),
  };
}

const known = (values: readonly (number | null)[]) => values.filter((value) => value !== null);

/** Tokens after the first over the time after the first. Null when either is unknown. */
function decodeRate({ outputTokens, firstTokenMs, runMs }: Row): number | null {
  if (outputTokens === null || firstTokenMs === null || runMs === null) return null;
  const ms = runMs - firstTokenMs;
  return outputTokens < 2 || ms <= 0 ? null : ((outputTokens - 1) * 1000) / ms;
}

function prefillRate({ inputTokens, firstTokenMs }: Row): number | null {
  if (inputTokens === null || firstTokenMs === null || firstTokenMs <= 0) return null;
  return (inputTokens * 1000) / firstTokenMs;
}

const kindOf = ({ unified, vram }: MemoryReading): MemoryKind =>
  unified ? "unified" : vram === null ? "system" : "discrete";

/** Extremes over all readings. One missing reading makes them unknown, since it may hide a peak. */
class MemoryTracker {
  readonly #readings: MemoryReading[] = [];
  readonly #probe: MemoryProbe;
  #broken = false;
  constructor(probe: MemoryProbe) {
    this.#probe = probe;
  }

  async sample(): Promise<MemoryReading | null> {
    const reading = await this.#probe().catch(() => null);
    if (reading === null) this.#broken = true;
    else this.#readings.push(reading);
    return reading;
  }

  summary(): MemorySummary | null {
    const [first] = this.#readings;
    if (this.#broken || first === undefined) return null;
    const kind = kindOf(first);
    if (this.#readings.some((r) => kindOf(r) !== kind)) return null;
    const vram = this.#readings.map((r) => r.vram).filter((v) => v !== null);
    const swap = known(this.#readings.map((r) => r.swapUsedBytes));
    return {
      kind,
      peakUsedBytes: Math.max(...this.#readings.map((r) => r.usedBytes)),
      minAvailableBytes: Math.min(...this.#readings.map((r) => r.availableBytes)),
      peakVramBytes:
        vram.length === 0
          ? null
          : Math.max(...vram.map((all) => all.reduce((n, v) => n + v.usedBytes, 0))),
      minAvailableVramBytes:
        vram.length === 0 ? null : Math.min(...vram.flat().map((v) => v.totalBytes - v.usedBytes)),
      swapGrowthBytes:
        swap.length === 0 || swap.length < this.#readings.length
          ? null
          : Math.max(...swap) - (swap[0] ?? 0),
      peakSwapUsedBytes: swap.length === this.#readings.length ? Math.max(...swap) : null,
    };
  }
}

/** Nearest-rank over every request, with failures ranked last. */
function latency(rows: readonly Row[]): Latency {
  const sorted = rows.map((row) => row.totalMs ?? Infinity).sort((a, b) => a - b);
  const at = (p: number) => {
    const value = sorted[Math.ceil(p * sorted.length) - 1];
    return value === undefined || value === Infinity ? null : value;
  };
  return { p50: at(0.5), p95: at(0.95) };
}

/** Refusals that happen before a model runs. They are never scored as its failure. */
const NOT_RUN: readonly GatewayErrorCode[] = [
  "invalid_request",
  "policy_denied",
  "no_route",
  "unknown_tool",
  "context_overflow",
  "overloaded",
];

/** Failures of the answer itself, which show that the runtime is still there. */
const ANSWERED: readonly Row["outcome"][] = [
  "ok",
  "invalid_tool_call",
  "output_limit",
  "malformed_response",
];

/** Why an error ends the cell, or null when it is a failure of the model or runtime. */
function stopFor(error: GatewayError): StopReason | null {
  if (error.code === "model_unavailable") return "runtime_lost";
  if (error.code === "cancelled") return "cancelled";
  if (NOT_RUN.includes(error.code) || error.reason === "runtime_rejected_request") {
    return "misconfigured";
  }
  return null;
}

/** Runs one cell with no retries. Any early stop leaves it unscored. */
export async function runCell(planned: PlannedCell, options: RunOptions): Promise<CellResult> {
  const { cell } = planned;
  if (planned.blocked.length > 0) return { cell, status: "blocked", reasons: planned.blocked };
  if (options.processPerRequest === true && (cell.concurrency !== 1 || cell.phase !== "cold")) {
    throw new RangeError("the fresh-process protocol needs a cold cell at concurrency one");
  }
  const clock = options.clock ?? systemClock;
  if (!(options.memoryFloorBytes >= 0)) throw new RangeError("the memory floor is not usable");
  const { machine } = options;
  if (machine === "") throw new RangeError("the machine needs a name");
  const maxOutputTokens = options.maxOutputTokens ?? 128;
  // Leave room for the template and tool schema as well as the reserved output.
  const promptTokens = Math.floor((cell.contextTokens - maxOutputTokens) * 0.9);
  const seed = options.seed ?? randomInt(2 ** 31);
  const memory = new MemoryTracker(options.memory);
  const rows: Row[] = [];
  const warmups: Row[] = [];
  const halt = new AbortController();
  const state: { stopped: StopReason | null; model: GatewayResult["model"] | null } = {
    stopped: null,
    model: null,
  };
  const stop = (reason: StopReason) => {
    state.stopped ??= reason;
    halt.abort();
  };
  const cancel = () => {
    stop("cancelled");
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted === true) cancel();

  // One reading at a time. The first is taken before the runtime loads anything.
  let reading: Promise<void> = Promise.resolve();
  const sample = () =>
    (reading = reading.then(async () => {
      const taken = await memory.sample();
      if (options.memoryFloorBytes === 0) return;
      if (taken === null) stop("memory_unreadable");
      else if (taken.availableBytes < options.memoryFloorBytes) stop("memory_floor");
    }));
  const timer: { active: boolean; cancel: () => void } = { active: true, cancel: () => undefined };
  const watch = () => {
    timer.cancel = clock.after(MEMORY_INTERVAL_MS, () => {
      void sample().then(() => {
        if (timer.active) watch();
      });
    });
  };
  const stopWatching = () => {
    timer.active = false;
    timer.cancel();
  };
  const endSampling = async () => {
    stopWatching();
    await sample();
  };
  const notStarted = async (closed: boolean): Promise<CellResult> => {
    await endSampling();
    options.signal?.removeEventListener("abort", cancel);
    const reason = state.stopped ?? "runtime_not_started";
    const { evidenceClass } = options;
    return {
      ...{ cell, status: "stopped", machine, evidenceClass },
      reason,
      seed,
      rows,
      closed,
    };
  };
  await sample();
  // Loading a model could be what takes the machine down, so check before that.
  if (halt.signal.aborted) return notStarted(true);
  watch();

  const opening = clock.now();
  let session: Session;
  try {
    session = await options.open(cell);
  } catch {
    // Part of it may still be running, and there is no session to close it with.
    return notStarted(false);
  }
  const openMs = clock.now() - opening;
  const evidenceClass = session.gateway.synthetic ? "synthetic" : options.evidenceClass;

  /** The planned runtime must run the pinned model. Only a synthetic session needs no pin. */
  const isPlanned = ({ model, runtime }: GatewayResult) =>
    planned.pinned === null
      ? evidenceClass === "synthetic"
      : model.revision === planned.pinned.revision &&
        model.weightsDigest === planned.pinned.weightsDigest &&
        (options.expectedTokenizer === undefined ||
          model.tokenizer === options.expectedTokenizer) &&
        (runtime === cell.runtime || evidenceClass === "synthetic");

  const send = async (index: number): Promise<Row> => {
    const task = (options.workload ?? makeTask)(
      cell.route,
      // Mixed with the cell, so no two cells share a prompt either.
      Number.parseInt(
        sha256(`${seed}/${options.matchedPromptKey ?? cellId(cell)}/${index}`).slice(7, 15),
        16,
      ),
      Math.floor(promptTokens * session.bytesPerToken),
    );
    const usesTools = task.input.operation === "propose_tool";
    const request: GatewayRequest = {
      project: "benchmark",
      principal: { id: "bench", role: "runner" },
      classification: "public",
      purpose: "evaluation",
      route: cell.route,
      input: task.input,
      contextLimit: cell.contextTokens,
      deadlineMs: options.deadlineMs ?? 600_000,
      // One attempt: a retry would hide a failure.
      budget: { maxOutputTokens, maxAttempts: 1 },
      sampling: { temperature: 0, seed: 1 },
      ...options.requestScope,
    };
    try {
      const result = await session.gateway.run(request, halt.signal);
      const { output, timing, usage } = result;
      if (
        !isPlanned(result) ||
        ((options.matchedPromptKey !== undefined || options.processPerRequest === true) &&
          result.evidenceClass !== evidenceClass)
      )
        stop("wrong_model");
      const nativeTiming = session.takeNativeTiming?.(result) ?? null;
      if (options.processPerRequest === true && nativeTiming === null) stop("wrong_model");
      const short = usage.inputTokens !== null && usage.inputTokens < promptTokens * MIN_FILL;
      if (short && scalesWithContext(cell.route)) stop("misconfigured");
      if (options.processPerRequest === true && usage.inputTokens === null) stop("misconfigured");
      state.model = result.model;
      return {
        index,
        outcome: "ok",
        queueMs: timing.queueMs,
        firstTokenMs: timing.firstTokenMs,
        runMs: timing.runMs,
        totalMs: timing.totalMs,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        validToolCall: usesTools ? output.kind === "text" && output.proposedCalls.length > 0 : null,
        accepted: task.accept(result),
        ...(task.structuredOutputValid === undefined
          ? {}
          : { structuredOutputValid: task.structuredOutputValid(result) }),
        ...(nativeTiming === null ? {} : { nativeTiming }),
      };
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      const reason = stopFor(error);
      if (reason !== null) stop(reason);
      return {
        index,
        outcome: error.code,
        queueMs: null,
        firstTokenMs: null,
        runMs: null,
        totalMs: null,
        inputTokens: null,
        outputTokens: null,
        validToolCall: usesTools ? false : null,
        accepted: false,
        ...(task.structuredOutputValid === undefined ? {} : { structuredOutputValid: false }),
      };
    }
  };

  const measure = async (): Promise<Ran> => {
    // A cold cell measures the first requests after a start, so it has no warm-up.
    if (cell.phase === "warm" || options.processPerRequest === true) {
      for (let i = 0; i < WARMUPS && state.stopped === null; i++) {
        const row = await send(-1 - i);
        warmups.push(row);
        if (!ANSWERED.includes(row.outcome)) stop("warmup_failed");
      }
    }
    const started = clock.now();
    let next = 0;
    const worker = async () => {
      while (next < MEASURED && state.stopped === null) {
        const row = await send(next++);
        rows.push(row);
      }
    };
    const workers = Array.from({ length: cell.concurrency }, worker);
    try {
      await Promise.all(workers);
    } catch (error) {
      // An unexpected error. End the other workers before the session closes under them.
      next = MEASURED;
      halt.abort();
      await Promise.allSettled(workers);
      throw error;
    }
    const wallMs = clock.now() - started;
    rows.sort((a, b) => a.index - b.index);
    // A runtime that dies on the last request looks like one failed answer. Ask once more.
    if (!ANSWERED.includes(rows.at(-1)?.outcome ?? "ok") && state.stopped === null) {
      const outcome =
        options.processPerRequest === true ? rows.at(-1)?.outcome : (await send(MEASURED)).outcome;
      if (outcome !== undefined && !ANSWERED.includes(outcome)) {
        stop(outcome === "deadline_exceeded" ? "unresponsive" : "runtime_lost");
      }
    }
    await endSampling();
    if (state.stopped !== null) {
      const reason = state.stopped;
      return { cell, status: "stopped", machine, evidenceClass, reason, seed, rows, closed: true };
    }

    const toolRows = rows.filter((row) => row.validToolCall !== null);
    const accepted = rows.filter((row) => row.accepted).length;
    return {
      cell,
      status: "complete",
      machine,
      evidenceClass,
      declaredModel: state.model,
      runtimeVersion: session.runtimeVersion,
      seed,
      rows,
      summary: {
        openMs,
        firstRequestMs: rows[0]?.totalMs ?? null,
        minInputTokens: rows.some((row) => row.outcome === "ok" && row.inputTokens === null)
          ? null
          : (known(rows.map((row) => row.inputTokens)).sort((a, b) => a - b)[0] ?? null),
        wallMs,
        failures: rows.filter((row) => row.outcome !== "ok").length,
        firstTokenMs: percentiles(known(rows.map((row) => row.firstTokenMs))),
        latencyMs: latency(rows),
        prefillTokensPerSecond:
          options.processPerRequest === true ? null : percentiles(known(rows.map(prefillRate))),
        decodeTokensPerSecond:
          options.processPerRequest === true ? null : percentiles(known(rows.map(decodeRate))),
        validToolCalls:
          toolRows.length === 0
            ? null
            : wilson(toolRows.filter((row) => row.validToolCall === true).length, toolRows.length),
        accepted: wilson(accepted, rows.length),
        acceptedPerHour: wallMs > 0 ? (accepted * 3_600_000) / wallMs : null,
        memory: memory.summary(),
      },
      closed: true,
    };
  };
  let closed: boolean;
  let result: Ran;
  try {
    result = await measure();
  } finally {
    stopWatching();
    options.signal?.removeEventListener("abort", cancel);
    // A failed shutdown must not cost the measurements, or hide the error that came first.
    closed = await closes(session, clock);
  }
  return {
    ...result,
    closed,
    ...(options.processPerRequest === true ? { processPerRequest: { warmups } } : {}),
  };
}

export { cellId };
