import type { Gateway, GatewayRequest, GatewayResult } from "@generatedart/gateway";

export interface Amounts {
  readonly requests: number;
  readonly tokens: number;
  readonly busyMs: number;
  /** Null when the device has no dated rate. */
  readonly costMicros: number | null;
}

/** Null leaves a resource uncapped. */
export type BudgetLimits = { readonly [K in keyof Amounts]: number | null };

export type BudgetResource = keyof Amounts | "unknown_cost" | "stopped";

export class BudgetExhausted extends Error {
  override readonly name = "BudgetExhausted";
  readonly resource: BudgetResource;
  constructor(resource: BudgetResource) {
    super(`budget_exhausted: ${resource}`);
    this.resource = resource;
  }
}

export interface Reservation {
  /**
   * Replaces the reservation with what was used. An omitted or null amount was not measured
   * and is charged as reserved. Calling it again has no effect.
   */
  settle(actual: Partial<Amounts>): void;
}

const RESOURCES = ["requests", "tokens", "busyMs", "costMicros"] as const;

/**
 * Caps on time, tokens and spend. Work reserves its worst case before starting, so concurrent
 * jobs cannot overshoot together. The first refusal stops the budget for good: `signal`
 * aborts, `onStop` fires once, and only a new budget resumes work.
 */
export class Budget {
  readonly #limits: BudgetLimits;
  readonly #held: Record<keyof Amounts, number> = {
    requests: 0,
    tokens: 0,
    busyMs: 0,
    costMicros: 0,
  };
  readonly #controller = new AbortController();
  readonly #onStop: (resource: BudgetResource) => void;

  constructor(limits: BudgetLimits, onStop: (resource: BudgetResource) => void = () => undefined) {
    for (const resource of RESOURCES) {
      const limit = limits[resource];
      if (limit !== null && !(limit >= 0 && Number.isFinite(limit))) {
        throw new RangeError(`${resource} limit is not a usable number`);
      }
    }
    this.#limits = limits;
    this.#onStop = onStop;
  }

  /** Aborts when the budget stops. Pass it to running work. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Amounts used or reserved so far. */
  get held(): Readonly<Record<keyof Amounts, number>> {
    return { ...this.#held };
  }

  stop(resource: BudgetResource): void {
    if (this.signal.aborted) return;
    this.#controller.abort(new BudgetExhausted(resource));
    this.#onStop(resource);
  }

  reserve(worstCase: Amounts): Reservation {
    if (this.signal.aborted) throw new BudgetExhausted("stopped");
    for (const resource of RESOURCES) {
      const amount = worstCase[resource];
      if (amount !== null && !(amount >= 0 && Number.isFinite(amount))) {
        throw new RangeError(`${resource} reservation is not a usable number`);
      }
      const limit = this.#limits[resource];
      if (limit === null) continue;
      if (amount === null) return this.#refuse("unknown_cost");
      if (this.#held[resource] + amount > limit) return this.#refuse(resource);
    }
    for (const resource of RESOURCES) this.#held[resource] += worstCase[resource] ?? 0;
    let open = true;
    return {
      settle: (actual) => {
        if (!open) return;
        open = false;
        for (const resource of RESOURCES) {
          const used = actual[resource];
          if (used !== undefined && used !== null) {
            this.#held[resource] += used - (worstCase[resource] ?? 0);
          }
          const limit = this.#limits[resource];
          if (limit !== null && this.#held[resource] > limit) this.stop(resource);
        }
      },
    };
  }

  #refuse(resource: BudgetResource): never {
    this.stop(resource);
    throw new BudgetExhausted(resource);
  }
}

/**
 * Runs a gateway request inside a budget. The reservation covers every allowed attempt. A
 * failed request is charged in full because its real use is not known.
 */
export async function runWithinBudget(
  gateway: Gateway,
  budget: Budget,
  request: GatewayRequest,
  costOf: (busyMs: number) => number | null = () => null,
): Promise<GatewayResult> {
  const { maxAttempts } = request.budget;
  const reservation = budget.reserve({
    requests: 1,
    tokens: request.contextLimit * maxAttempts,
    busyMs: request.deadlineMs,
    costMicros: costOf(request.deadlineMs),
  });
  const result = await gateway.run(request, budget.signal);
  const { inputTokens, outputTokens } = result.usage;
  // Only a single attempt has fully known use. Earlier attempts reported nothing.
  if (result.attempts.length === 1) {
    reservation.settle({
      busyMs: result.timing.totalMs,
      costMicros: costOf(result.timing.totalMs),
      ...(inputTokens === null || outputTokens === null
        ? {}
        : { tokens: inputTokens + outputTokens }),
    });
  } else reservation.settle({});
  return result;
}
