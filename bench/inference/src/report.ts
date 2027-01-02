import {
  canonicalize,
  type Draft,
  type Receipt,
  sealRecord,
  sha256,
  type Sha256,
  type Subject,
} from "@generatedart/contracts";
import type { Route } from "@generatedart/gateway";
import { cellId } from "./matrix.ts";
import type { describeHost } from "./host.ts";
import { MEASURED, type CellResult, type MemoryKind, type StopReason } from "./run.ts";
import { scalesWithContext } from "./workload.ts";

type Complete = Extract<CellResult, { status: "complete" }>;

export interface Comparison {
  /** Conditions shared by every compared cell. */
  readonly condition: string;
  /** Cells that no other cell with the same kind of memory beats. */
  readonly pareto: readonly string[];
  readonly dominated: readonly string[];
  /** Cells that could not be compared, with the reason. Never treated as worst or best. */
  readonly excluded: readonly { readonly cell: string; readonly reason: string }[];
}

interface Measures {
  readonly kind: MemoryKind;
  /** Higher is better for each entry. */
  readonly values: readonly number[];
}

/** Why a cell cannot be compared, or its measures. */
function measures({ cell, summary, closed }: Complete): Measures | string {
  if (!closed) return "teardown_unconfirmed";
  const { latencyMs, memory, accepted } = summary;
  if (memory === null) return "memory_not_measured";
  if (accepted.hits === 0) return "nothing_accepted";
  // Later requests of a cold cell meet a warm runtime, so only the first one describes it.
  const time = cell.phase === "cold" ? summary.firstRequestMs : latencyMs.p95;
  if (time === null) return "too_many_failures";
  const { kind, peakUsedBytes, peakVramBytes } = memory;
  return {
    kind,
    values: [accepted.hits / accepted.total, -time, -peakUsedBytes, -(peakVramBytes ?? 0)],
  };
}

/**
 * Compares configurations under equal conditions on one machine. Synthetic and observed never
 * mix. A blocked cell ran nowhere, so it is listed with every machine's real measurements.
 */
export function compare(results: readonly CellResult[]): Comparison[] {
  const groups = new Map<string, CellResult[]>();
  const add = (key: string, result: CellResult) => {
    groups.set(key, [...(groups.get(key) ?? []), result]);
  };
  const conditionOf = ({ cell }: CellResult, evidence: string) =>
    `${evidence}/${cell.route}/${cell.contextTokens}ctx/c${cell.concurrency}/${cell.phase}`;
  const ran = results.filter((r) => r.status !== "blocked");
  for (const result of ran) {
    add(`${conditionOf(result, result.evidenceClass)}/${result.machine}`, result);
  }
  const measured = [...groups.keys()];
  for (const result of results.filter((r) => r.status === "blocked")) {
    const condition = conditionOf(result, "observed");
    const matching = measured.filter((key) => key.startsWith(`${condition}/`));
    for (const key of matching.length === 0 ? [condition] : matching) add(key, result);
  }
  return [...groups.entries()].sort().map(([condition, members]) => {
    const scored: ({ cell: string } & Measures)[] = [];
    const excluded: { cell: string; reason: string }[] = [];
    for (const member of members) {
      const cell = cellId(member.cell);
      if (member.status !== "complete") {
        excluded.push({
          cell,
          reason: member.status === "blocked" ? member.reasons.join(",") : member.reason,
        });
        continue;
      }
      const values = measures(member);
      if (typeof values === "string") excluded.push({ cell, reason: values });
      else scored.push({ cell, ...values });
    }
    const beaten = ({ kind, values: a }: Measures) =>
      scored.some(
        ({ kind: other, values: b }) =>
          other === kind &&
          b.every((value, i) => value >= (a[i] ?? 0)) &&
          b.some((value, i) => value > (a[i] ?? 0)),
      );
    return {
      condition,
      pareto: scored.filter((s) => !beaten(s)).map((s) => s.cell),
      dominated: scored.filter((s) => beaten(s)).map((s) => s.cell),
      excluded,
    };
  });
}

/** The question is asked for one context size on one machine at a time. */
export interface CapacityNeed {
  readonly machine: string;
  readonly contextTokens: number;
  readonly memory: MemoryKind;
  readonly minAcceptedLow: number;
  readonly maxLatencyP95Ms: number;
  /** Memory a simultaneous render needs, from a measurement. Null when not measured. */
  readonly renderBytes: number | null;
  /** The same for accelerator memory. Needed only when it is discrete. */
  readonly renderVramBytes: number | null;
  readonly safetyBytes: number;
}

export type CapacityDecision =
  | { readonly status: "hardware_blocked"; readonly reason: string }
  | { readonly status: "no_qualifying_cell"; readonly reason: string }
  | {
      readonly status: "decided";
      /** Lowest peak of the memory that holds the model: VRAM when discrete. */
      readonly minimum: string;
      /** Most accepted results per hour at concurrency 1. */
      readonly pilot: string;
      /** Most accepted results per hour at any concurrency. */
      readonly scale: string;
    };

const CRASHES: readonly StopReason[] = [
  "memory_floor",
  "runtime_lost",
  "unresponsive",
  "warmup_failed",
];

/** Decides one route, only from observed, complete, warm cells. Synthetic results cannot qualify one. */
export function decideCapacity(
  route: Route,
  results: readonly CellResult[],
  need: CapacityNeed,
): CapacityDecision {
  return capacity(route, results, need, "throughput");
}

/**
 * The host verifier authenticates an independent review of the exact warm trial and its
 * concurrent render evidence. The upper tier is the largest tested qualifying concurrency,
 * at this context and hardware, with no extrapolation.
 */
export function decideReviewedCapacity(
  route: Route,
  results: readonly CellResult[],
  need: CapacityNeed,
  verified: (run: Complete) => boolean,
) {
  const eligible = results.filter((run) => {
    if (run.status !== "complete") return true;
    if (
      run.evidenceClass !== "observed" ||
      run.cell.phase !== "warm" ||
      !run.closed ||
      run.processPerRequest !== undefined ||
      run.rows.length !== MEASURED
    )
      return false;
    try {
      return (verified(run) as unknown) === true;
    } catch {
      return false;
    }
  });
  const decision = capacity(route, eligible, need, "concurrency");
  return decision.status === "decided"
    ? {
        status: decision.status,
        minimum: decision.minimum,
        recommended: decision.pilot,
        maximumTested: decision.scale,
      }
    : decision;
}

function capacity(
  route: Route,
  results: readonly CellResult[],
  need: CapacityNeed,
  scaleBy: "throughput" | "concurrency",
): CapacityDecision {
  const observed = results.filter(
    (r): r is Complete =>
      r.status === "complete" &&
      r.evidenceClass === "observed" &&
      r.declaredModel !== null &&
      r.closed &&
      r.machine === need.machine &&
      r.cell.route === route &&
      r.cell.contextTokens === need.contextTokens &&
      r.summary.memory?.kind === need.memory &&
      r.cell.phase === "warm",
  );
  if (observed.length === 0) {
    return { status: "hardware_blocked", reason: "no_observed_measurements" };
  }
  const { renderBytes, renderVramBytes, safetyBytes } = need;
  const discrete = need.memory === "discrete";
  if (renderBytes === null || (discrete && renderVramBytes === null)) {
    return { status: "hardware_blocked", reason: "render_memory_not_measured" };
  }
  // A later success does not explain an earlier crash of the same configuration.
  const crashed = new Set(
    results
      .filter(
        (r) =>
          r.status === "stopped" &&
          r.evidenceClass === "observed" &&
          r.machine === need.machine &&
          CRASHES.includes(r.reason),
      )
      .map((r) => cellId(r.cell)),
  );
  const fit = observed.filter(({ cell, summary }) => {
    const { latencyMs, memory, accepted, minInputTokens } = summary;
    const spareVram = memory?.minAvailableVramBytes ?? null;
    return (
      !crashed.has(cellId(cell)) &&
      // Without a count from the runtime, nothing shows that the context was really used.
      (minInputTokens !== null || !scalesWithContext(route)) &&
      accepted.low >= need.minAcceptedLow &&
      latencyMs.p95 !== null &&
      latencyMs.p95 <= need.maxLatencyP95Ms &&
      memory !== null &&
      memory.minAvailableBytes >= renderBytes + safetyBytes &&
      (!discrete ||
        (spareVram !== null && spareVram >= (renderVramBytes ?? Infinity) + safetyBytes)) &&
      memory.swapGrowthBytes === 0
    );
  });
  const best = (cells: readonly Complete[], score: (c: Complete) => number) =>
    cells.toSorted((a, b) => score(b) - score(a) || (cellId(a.cell) < cellId(b.cell) ? -1 : 1))[0];
  const minimum = best(fit, (c) => {
    const { memory } = c.summary;
    return -((discrete ? memory?.peakVramBytes : memory?.peakUsedBytes) ?? Infinity);
  });
  const perHour = (c: Complete) => c.summary.acceptedPerHour ?? -Infinity;
  const scale = best(fit, scaleBy === "throughput" ? perHour : (c) => c.cell.concurrency);
  const pilot = best(
    fit.filter((c) => c.cell.concurrency === 1),
    perHour,
  );
  if (minimum === undefined || scale === undefined || pilot === undefined) {
    return { status: "no_qualifying_cell", reason: "need_not_met" };
  }
  return {
    status: "decided",
    minimum: cellId(minimum.cell),
    pilot: cellId(pilot.cell),
    scale: cellId(scale.cell),
  };
}

export interface ReceiptContext {
  readonly subject: Subject;
  readonly actorId: string;
  readonly policyVersion: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly host: Awaited<ReturnType<typeof describeHost>>;
  readonly recipeDigest?: Sha256;
}

/**
 * The evidence files of a cell and a receipt that names their digests. `result.json` says what
 * ran where, and `rows.jsonl` holds the raw rows.
 */
export function toReceipt(
  result: CellResult,
  context: ReceiptContext,
): { files: { name: string; content: string }[]; receipt: Receipt } {
  const { rows = [], ...about } = { rows: undefined, ...result };
  const files = [
    {
      name: "result.json",
      content: `${canonicalize({
        ...about,
        host: context.host,
        ...(context.recipeDigest === undefined ? {} : { recipeDigest: context.recipeDigest }),
      })}\n`,
    },
    { name: "rows.jsonl", content: rows.map((r) => `${canonicalize(r)}\n`).join("") },
  ].filter(({ content }) => content !== "");
  const id = sha256(`${cellId(result.cell)}\n${context.startedAt}`).slice(7, 31);
  const complete = result.status === "complete" && result.closed;
  const receipt = sealRecord<"Receipt">({
    schema: "Receipt",
    schemaVersion: 1,
    id: `rcp_bench-${id}`,
    project: "benchmark",
    classification: "public",
    policyVersion: context.policyVersion,
    createdAt: context.finishedAt,
    provenance: {
      producer: context.actorId,
      method: "deterministic",
      evidenceClass: result.status === "blocked" ? "observed" : result.evidenceClass,
      derivedFrom: [],
    },
    subject: context.subject,
    task: null,
    actor: { id: context.actorId, role: "runner" },
    action: "benchmark_cell",
    // The run completed. This says nothing about whether the model is good enough.
    outcome: complete ? "pass" : result.status === "blocked" ? "blocked" : "incomplete",
    reasonCode: complete
      ? null
      : result.status === "blocked"
        ? (result.reasons[0] ?? "blocked")
        : result.status === "stopped"
          ? result.reason
          : "teardown_unconfirmed",
    attempt: 1,
    leaseEpoch: null,
    startedAt: context.startedAt,
    finishedAt: context.finishedAt,
    patchDigest: null,
    checks: [],
    artifacts: files.map(({ name, content }) => ({
      name,
      digest: sha256(content),
      byteLength: Buffer.byteLength(content),
    })),
  } satisfies Draft<Receipt>);
  return { files, receipt };
}
