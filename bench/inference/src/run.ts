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
import { makeTask } from "./workload.ts";

export const WARMUPS = 3;
export const MEASURED = 20;
const MEMORY_INTERVAL_MS = 250;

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
  readonly acceptedPerHour: number;
  readonly memory: MemorySummary | null;
}

/** Kinds are not comparable: unified memory is shared with the display and every program. */
export type MemoryKind = "unified" | "discrete" | "system";

/** From before the runtime started to after the last request. */
export interface MemorySummary {
  readonly kind: MemoryKind;
  readonly peakUsedBytes: number;
  readonly minAvailableBytes: number;
  readonly peakVramBytes: number | null;
  readonly minAvailableVramBytes: number | null;
  readonly swapGrowthBytes: number | null;
}

export type StopReason =
  | "memory_floor"
  | "runtime_not_started"
  | "runtime_lost"
  | "warmup_failed"
  | "cancelled"
  /** A request was refused before any model ran, so the cell says nothing about the model. */
  | "misconfigured"
  /** The model that answered is not the pinned one. */
  | "wrong_model";

export type CellResult = { readonly cell: Cell } & (
  | { readonly status: "blocked"; readonly reasons: readonly BlockReason[] }
  /** Partial rows are kept as evidence and never summarized. */
  | {
      readonly status: "stopped";
      readonly evidenceClass: "synthetic" | "observed";
      readonly reason: StopReason;
      readonly rows: readonly Row[];
    }
  | {
      readonly status: "complete";
      readonly evidenceClass: "synthetic" | "observed";
      /** What answered. Null when no request succeeded. */
      readonly model: GatewayResult["model"] | null;
      readonly runtimeVersion: string | null;
      readonly rows: readonly Row[];
      readonly summary: CellSummary;
    }
);

export interface Session {
  readonly gateway: Gateway;
  readonly runtimeVersion: string | null;
  /** Average bytes per token for this tokenizer, used only to size prompts. */
  readonly bytesPerToken: number;
  close(): Promise<void>;
}

export interface RunOptions {
  /** What the caller says it is running. A synthetic gateway overrides `observed`. */
  readonly evidenceClass: "synthetic" | "observed";
  /** Starts or connects to the runtime. For a cold cell it must be a fresh start. */
  readonly open: (cell: Cell) => Promise<Session>;
  readonly memory: MemoryProbe;
  /** Stop a cell when available memory falls below this. */
  readonly memoryFloorBytes: number;
  readonly deadlineMs?: number;
  readonly maxOutputTokens?: number;
  readonly clock?: Clock;
  readonly seed?: number;
  readonly signal?: AbortSignal;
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
      peakVramBytes: vram.length === 0 ? null : Math.max(...vram.map((v) => v.usedBytes)),
      minAvailableVramBytes:
        vram.length === 0 ? null : Math.min(...vram.map((v) => v.totalBytes - v.usedBytes)),
      swapGrowthBytes:
        swap.length === 0 || swap.length < this.#readings.length
          ? null
          : Math.max(...swap) - (swap[0] ?? 0),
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
  const clock = options.clock ?? systemClock;
  const maxOutputTokens = options.maxOutputTokens ?? 128;
  const memory = new MemoryTracker(options.memory);
  const rows: Row[] = [];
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
      if (taken !== null && taken.availableBytes < options.memoryFloorBytes) stop("memory_floor");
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
  await sample();
  watch();

  let session: Session;
  try {
    session = await options.open(cell);
  } catch {
    await endSampling();
    options.signal?.removeEventListener("abort", cancel);
    const reason = state.stopped ?? "runtime_not_started";
    return { cell, status: "stopped", evidenceClass: options.evidenceClass, reason, rows };
  }
  const evidenceClass = session.gateway.synthetic ? "synthetic" : options.evidenceClass;

  /** The registered model must be the pinned one. Only a synthetic session needs no pin. */
  const isPinned = ({ revision, weightsDigest }: GatewayResult["model"]) =>
    planned.pinned === null
      ? evidenceClass === "synthetic"
      : revision === planned.pinned.revision && weightsDigest === planned.pinned.weightsDigest;

  const send = async (index: number): Promise<Row> => {
    // Leave room for the template and tool schema as well as the reserved output.
    const promptTokens = Math.floor((cell.contextTokens - maxOutputTokens) * 0.9);
    const task = makeTask(
      cell.route,
      (options.seed ?? 1) * 1_000_003 + index,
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
    };
    try {
      const result = await session.gateway.run(request, halt.signal);
      const { output, timing, usage } = result;
      if (!isPinned(result.model)) stop("wrong_model");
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
      };
    }
  };

  try {
    // A cold cell measures the first requests after a start, so it has no warm-up.
    if (cell.phase === "warm") {
      for (let i = 0; i < WARMUPS && state.stopped === null; i++) {
        const row = await send(-1 - i);
        if (row.outcome !== "ok") stop("warmup_failed");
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
    await Promise.all(Array.from({ length: cell.concurrency }, worker));
    const wallMs = clock.now() - started;
    rows.sort((a, b) => a.index - b.index);
    // A runtime that dies on the last request looks like one failed answer. Ask once more.
    if (rows.at(-1)?.outcome !== "ok" && state.stopped === null) {
      const { outcome } = await send(MEASURED);
      if (outcome !== "ok") stop("runtime_lost");
    }
    await endSampling();
    if (state.stopped !== null) {
      return { cell, status: "stopped", evidenceClass, reason: state.stopped, rows };
    }

    const toolRows = rows.filter((row) => row.validToolCall !== null);
    const accepted = rows.filter((row) => row.accepted).length;
    return {
      cell,
      status: "complete",
      evidenceClass,
      model: state.model,
      runtimeVersion: session.runtimeVersion,
      rows,
      summary: {
        wallMs,
        failures: rows.filter((row) => row.outcome !== "ok").length,
        firstTokenMs: percentiles(known(rows.map((row) => row.firstTokenMs))),
        latencyMs: latency(rows),
        prefillTokensPerSecond: percentiles(known(rows.map(prefillRate))),
        decodeTokensPerSecond: percentiles(known(rows.map(decodeRate))),
        validToolCalls:
          toolRows.length === 0
            ? null
            : wilson(toolRows.filter((row) => row.validToolCall === true).length, toolRows.length),
        accepted: wilson(accepted, rows.length),
        acceptedPerHour: wallMs > 0 ? (accepted * 3_600_000) / wallMs : 0,
        memory: memory.summary(),
      },
    };
  } finally {
    stopWatching();
    options.signal?.removeEventListener("abort", cancel);
    await session.close();
  }
}

export { cellId };
