import {
  canonicalize,
  type Draft,
  type Receipt,
  sealRecord,
  sha256,
  type Subject,
} from "@generatedart/contracts";
import type { Route } from "@generatedart/gateway";
import { cellId } from "./matrix.ts";
import type { CellResult } from "./run.ts";

type Complete = Extract<CellResult, { status: "complete" }>;

export interface Comparison {
  /** Conditions shared by every compared cell. */
  readonly condition: string;
  /** Cells that no other cell beats on every measure. */
  readonly pareto: readonly string[];
  readonly dominated: readonly string[];
  /** Cells that could not be compared, with the reason. Never treated as worst or best. */
  readonly excluded: readonly { readonly cell: string; readonly reason: string }[];
}

/** Higher is better for each entry. Null when any measure is missing. */
function measures({ summary }: Complete): readonly number[] | null {
  const latency = summary.latencyMs;
  const memory = summary.peakVramBytes ?? summary.peakUsedBytes;
  if (latency === null || memory === null) return null;
  return [summary.accepted.hits / summary.accepted.total, -latency.p95, -memory];
}

/** Compares configurations under equal conditions. Synthetic and observed never mix. */
export function compare(results: readonly CellResult[]): Comparison[] {
  const groups = new Map<string, CellResult[]>();
  for (const result of results) {
    const { route, contextTokens, concurrency, phase } = result.cell;
    // Blocked cells are listed with real measurements, where their absence matters.
    const evidence = result.status === "blocked" ? "observed" : result.evidenceClass;
    const key = `${evidence}/${route}/${contextTokens}ctx/c${concurrency}/${phase}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  return [...groups.entries()].sort().map(([condition, members]) => {
    const scored: { cell: string; values: readonly number[] }[] = [];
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
      if (values === null) excluded.push({ cell, reason: "measurement_missing" });
      else scored.push({ cell, values });
    }
    const beaten = (a: readonly number[]) =>
      scored.some(
        ({ values: b }) =>
          b.every((value, i) => value >= (a[i] ?? 0)) && b.some((value, i) => value > (a[i] ?? 0)),
      );
    return {
      condition,
      pareto: scored.filter((s) => !beaten(s.values)).map((s) => s.cell),
      dominated: scored.filter((s) => beaten(s.values)).map((s) => s.cell),
      excluded,
    };
  });
}

export interface CapacityNeed {
  readonly minAcceptedLow: number;
  readonly maxLatencyP95Ms: number;
  /** Memory a simultaneous render needs, from a measurement. Null when not measured. */
  readonly renderBytes: number | null;
  readonly safetyBytes: number;
}

export type CapacityDecision =
  | { readonly status: "hardware_blocked"; readonly reason: string }
  | { readonly status: "no_qualifying_cell"; readonly reason: string }
  | {
      readonly status: "decided";
      /** Lowest peak memory that meets the need. */
      readonly minimum: string;
      /** Most accepted results per hour at concurrency 1. */
      readonly pilot: string;
      /** Most accepted results per hour at any concurrency. */
      readonly scale: string;
    };

/** Decides one route, only from observed, complete, warm cells. Synthetic results cannot qualify one. */
export function decideCapacity(
  route: Route,
  results: readonly CellResult[],
  need: CapacityNeed,
): CapacityDecision {
  const observed = results.filter(
    (r): r is Complete =>
      r.status === "complete" &&
      r.evidenceClass === "observed" &&
      r.cell.route === route &&
      r.cell.phase === "warm",
  );
  if (observed.length === 0) {
    return { status: "hardware_blocked", reason: "no_observed_measurements" };
  }
  const { renderBytes } = need;
  if (renderBytes === null) {
    return { status: "hardware_blocked", reason: "render_memory_not_measured" };
  }
  const fit = observed.filter(({ summary }) => {
    const { latencyMs, minAvailableBytes, swapGrowthBytes, accepted } = summary;
    return (
      accepted.low >= need.minAcceptedLow &&
      latencyMs !== null &&
      latencyMs.p95 <= need.maxLatencyP95Ms &&
      minAvailableBytes !== null &&
      minAvailableBytes >= renderBytes + need.safetyBytes &&
      swapGrowthBytes === 0
    );
  });
  const best = (cells: readonly Complete[], score: (c: Complete) => number) =>
    cells.toSorted((a, b) => score(b) - score(a) || (cellId(a.cell) < cellId(b.cell) ? -1 : 1))[0];
  const minimum = best(fit, (c) => -(c.summary.peakUsedBytes ?? Infinity));
  const scale = best(fit, (c) => c.summary.acceptedPerHour);
  const pilot = best(
    fit.filter((c) => c.cell.concurrency === 1),
    (c) => c.summary.acceptedPerHour,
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
}

/** Raw rows as canonical JSONL, plus a receipt that names their digest. */
export function toReceipt(
  result: CellResult,
  context: ReceiptContext,
): { rows: string; receipt: Receipt } {
  const rows =
    result.status === "blocked" ? "" : result.rows.map((r) => `${canonicalize(r)}\n`).join("");
  const id = sha256(cellId(result.cell)).slice(7, 31);
  const complete = result.status === "complete";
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
        : result.reason,
    attempt: 1,
    leaseEpoch: null,
    startedAt: context.startedAt,
    finishedAt: context.finishedAt,
    patchDigest: null,
    checks: [],
    artifacts:
      rows === ""
        ? []
        : [{ name: "rows.jsonl", digest: sha256(rows), byteLength: Buffer.byteLength(rows) }],
  } satisfies Draft<Receipt>);
  return { rows, receipt };
}
