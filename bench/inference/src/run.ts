import {
  type Clock,
  type Gateway,
  GatewayError,
  type GatewayErrorCode,
  type GatewayRequest,
  systemClock,
} from "@generatedart/gateway";
import { type Percentiles, percentiles } from "@generatedart/telemetry";
import type { MemoryProbe } from "./host.ts";
import { type BlockReason, type Cell, cellId, type PlannedCell } from "./matrix.ts";
import { makeTask } from "./workload.ts";

export const WARMUPS = 3;
export const MEASURED = 20;
const MEMORY_INTERVAL_MS = 250;

/** One measured request. Contains no prompt or output. */
export interface Row {
  readonly index: number;
  readonly outcome: "ok" | GatewayErrorCode;
  readonly firstTokenMs: number | null;
  readonly runMs: number | null;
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

export interface CellSummary {
  readonly wallMs: number;
  readonly failures: number;
  readonly firstTokenMs: Percentiles | null;
  readonly latencyMs: Percentiles | null;
  /** Prompt tokens over time to first token, so transport is included. */
  readonly prefillTokensPerSecond: Percentiles | null;
  readonly decodeTokensPerSecond: Percentiles | null;
  /** Failures count against both rates. */
  readonly validToolCalls: Rate | null;
  readonly accepted: Rate;
  readonly acceptedPerHour: number;
  readonly peakUsedBytes: number | null;
  readonly minAvailableBytes: number | null;
  readonly peakVramBytes: number | null;
  readonly swapGrowthBytes: number | null;
}

export type StopReason =
  "memory_floor" | "runtime_not_started" | "runtime_lost" | "warmup_failed" | "cancelled";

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
      readonly rows: readonly Row[];
      readonly summary: CellSummary;
    }
);

export interface Session {
  readonly gateway: Gateway;
  /** What the runtime claims to be. Any synthetic result overrides a claim of `observed`. */
  readonly evidenceClass: "synthetic" | "observed";
  /** Average bytes per token for this tokenizer, used only to size prompts. */
  readonly bytesPerToken: number;
  close(): Promise<void>;
}

export interface RunOptions {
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

class MemoryTracker {
  peakUsed: number | null = null;
  minAvailable: number | null = null;
  peakVram: number | null = null;
  #firstSwap: number | null = null;
  #peakSwap: number | null = null;
  readonly #probe: MemoryProbe;
  constructor(probe: MemoryProbe) {
    this.#probe = probe;
  }
  sample(): void {
    const reading = this.#probe();
    if (reading === null) return;
    this.peakUsed = Math.max(this.peakUsed ?? 0, reading.usedBytes);
    this.minAvailable = Math.min(this.minAvailable ?? Infinity, reading.availableBytes);
    if (reading.vramUsedBytes !== null) {
      this.peakVram = Math.max(this.peakVram ?? 0, reading.vramUsedBytes);
    }
    if (reading.swapUsedBytes !== null) {
      this.#firstSwap ??= reading.swapUsedBytes;
      this.#peakSwap = Math.max(this.#peakSwap ?? 0, reading.swapUsedBytes);
    }
  }
  get swapGrowth(): number | null {
    return this.#firstSwap === null || this.#peakSwap === null
      ? null
      : this.#peakSwap - this.#firstSwap;
  }
}

/** Runs one cell with no retries. Any early stop leaves it unscored. */
export async function runCell(planned: PlannedCell, options: RunOptions): Promise<CellResult> {
  const { cell } = planned;
  if (planned.blocked.length > 0) return { cell, status: "blocked", reasons: planned.blocked };
  const clock = options.clock ?? systemClock;
  const maxOutputTokens = options.maxOutputTokens ?? 128;
  const memory = new MemoryTracker(options.memory);
  const rows: Row[] = [];
  let session: Session;
  try {
    session = await options.open(cell);
  } catch {
    const reason = "runtime_not_started";
    return { cell, status: "stopped", evidenceClass: "observed", reason, rows };
  }
  const halt = new AbortController();
  const state: { stopped: StopReason | null; synthetic: boolean } = {
    stopped: null,
    synthetic: session.evidenceClass === "synthetic",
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

  let stopSampling: () => void = () => undefined;
  const sample = () => {
    memory.sample();
    if (memory.minAvailable !== null && memory.minAvailable < options.memoryFloorBytes) {
      stop("memory_floor");
      return;
    }
    stopSampling = clock.after(MEMORY_INTERVAL_MS, sample);
  };
  sample();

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
      if (result.evidenceClass === "synthetic") state.synthetic = true;
      return {
        index,
        outcome: "ok",
        firstTokenMs: timing.firstTokenMs,
        runMs: timing.runMs,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        validToolCall: usesTools ? output.kind === "text" && output.proposedCalls.length > 0 : null,
        accepted: task.accept(result),
      };
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      if (error.code === "model_unavailable") stop("runtime_lost");
      return {
        index,
        outcome: error.code,
        firstTokenMs: null,
        runMs: null,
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
    memory.sample();
    rows.sort((a, b) => a.index - b.index);
    const evidenceClass = state.synthetic ? "synthetic" : "observed";
    if (state.stopped !== null) {
      return { cell, status: "stopped", evidenceClass, reason: state.stopped, rows };
    }

    const toolRows = rows.filter((row) => row.validToolCall !== null);
    const accepted = rows.filter((row) => row.accepted).length;
    return {
      cell,
      status: "complete",
      evidenceClass,
      rows,
      summary: {
        wallMs,
        failures: rows.filter((row) => row.outcome !== "ok").length,
        firstTokenMs: percentiles(known(rows.map((row) => row.firstTokenMs))),
        latencyMs: percentiles(known(rows.map((row) => row.runMs))),
        prefillTokensPerSecond: percentiles(known(rows.map(prefillRate))),
        decodeTokensPerSecond: percentiles(known(rows.map(decodeRate))),
        validToolCalls:
          toolRows.length === 0
            ? null
            : wilson(toolRows.filter((row) => row.validToolCall === true).length, toolRows.length),
        accepted: wilson(accepted, rows.length),
        acceptedPerHour: wallMs > 0 ? (accepted * 3_600_000) / wallMs : 0,
        peakUsedBytes: memory.peakUsed,
        minAvailableBytes: memory.minAvailable,
        peakVramBytes: memory.peakVram,
        swapGrowthBytes: memory.swapGrowth,
      },
    };
  } finally {
    stopSampling();
    options.signal?.removeEventListener("abort", cancel);
    await session.close();
  }
}

export { cellId };
