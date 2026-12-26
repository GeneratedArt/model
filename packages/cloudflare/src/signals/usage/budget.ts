import { compareText, toMs, type MetricKind, type Signal, type Total } from "../contracts/index.ts";
import { ConnectorError } from "../../core/contracts/index.ts";

/** Limits how often a project may ask for billing data. Counted here, before any request. */
export class QueryBudget {
  readonly #used = new Map<string, number[]>();
  readonly #max: number;
  readonly #perMs: number;

  constructor(max: number, perMs: number) {
    this.#max = max;
    this.#perMs = perMs;
  }

  take(projectKey: string, now: number): void {
    const recent = (this.#used.get(projectKey) ?? []).filter((at) => at > now - this.#perMs);
    this.#used.set(projectKey, recent);
    const [first] = recent;
    if (recent.length >= this.#max && first !== undefined) {
      const wait = first + this.#perMs - now;
      throw new ConnectorError("rate_limited", "billing query budget is used up", wait);
    }
    recent.push(now);
  }
}

export interface BudgetRule {
  readonly limitNanoUsd: number;
  /** Share of the limit from which it is a warning. */
  readonly warnRatio: number;
}

/**
 * An incomplete total is a lower bound. It can show that a budget is exceeded and never that
 * it is kept.
 */
export function compareBudget(
  spent: Total,
  { limitNanoUsd, warnRatio }: BudgetRule,
): "exceeded" | "warning" | "within" | "unknown" {
  if (spent.value === null) return "unknown";
  if (spent.value > limitNanoUsd) return "exceeded";
  if (spent.value >= limitNanoUsd * warnRatio) return "warning";
  return spent.coverage.state === "complete" ? "within" : "unknown";
}

export interface CostPerOperation {
  readonly nanoUsd: number | null;
  readonly method: "metered cost of the window divided by completed operations of the window";
  /** Why there is no figure, or why it is only a bound. */
  readonly caveats: readonly string[];
}

/** Failed operations cost money too, and their cost is included in the figure. */
export function costPerOperation(cost: Total, completed: Total): CostPerOperation {
  const caveats = [
    ...(cost.coverage.reason === null ? [] : [`cost: ${cost.coverage.reason}`]),
    ...(completed.coverage.reason === null ? [] : [`operations: ${completed.coverage.reason}`]),
    ...(completed.value === 0 ? ["operations: none completed"] : []),
  ];
  return {
    nanoUsd:
      cost.value !== null && completed.value !== null && completed.value > 0
        ? cost.value / completed.value
        : null,
    method: "metered cost of the window divided by completed operations of the window",
    caveats,
  };
}

export interface SpikeRule {
  /** Complete earlier days needed before anything is called unusual. */
  readonly minDays: number;
  /** How many times the median of those days. */
  readonly ratio: number;
  readonly minIncrease: number;
}
export interface Spike {
  readonly windowStart: string;
  readonly value: number;
  readonly median: number;
}

/** Days far above the median of the days before them. Incomplete days are not a baseline. */
export function findSpikes(
  signals: readonly Signal[],
  kind: MetricKind,
  { minDays, ratio, minIncrease }: SpikeRule,
): Spike[] {
  const days = signals
    .filter((s) => s.kind === kind && s.value !== null)
    .sort((a, b) => compareText(a.windowStart, b.windowStart));
  if (new Set(days.map((s) => `${s.project}/${s.environment}/${s.scopeAlias}`)).size > 1) {
    throw new TypeError("spikes are found in one scope at a time");
  }
  return days.flatMap((day): Spike[] => {
    const before = days
      .filter((s) => s.coverage.state === "complete" && toMs(s.windowEnd) <= toMs(day.windowStart))
      .map((s) => s.value as number)
      .sort((a, b) => a - b);
    if (before.length < minDays) return [];
    const middle = before.length / 2;
    const median =
      ((before[Math.floor(middle)] as number) + (before[Math.ceil(middle) - 1] as number)) / 2;
    const value = day.value as number;
    return value >= median * ratio && value - median >= minIncrease
      ? [{ windowStart: day.windowStart, value, median }]
      : [];
  });
}
