import {
  type Attempt,
  type Gateway,
  GatewayError,
  type GatewayRequest,
  type GatewayResult,
} from "@generatedart/gateway";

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
   * and is charged as reserved. Calling it again has no effect. An unusable number throws
   * and leaves the reservation in place.
   */
  settle(actual: Partial<Amounts>): void;
}

const RESOURCES = ["requests", "tokens", "busyMs", "costMicros"] as const;

/**
 * Caps on time, tokens and spend. Work reserves its worst case before starting, so concurrent
 * jobs cannot overshoot together. The first refusal stops the budget for good: `signal`
 * aborts, `onStop` fires once (a failure in it, now or later, is ignored), and only a new budget resumes work.
 */
export class Budget {
  readonly #limits: BudgetLimits;
  /** Reservations and results whose cost nobody could tell. */
  #unpriced = 0;
  readonly #held: Record<keyof Amounts, number> = {
    requests: 0,
    tokens: 0,
    busyMs: 0,
    costMicros: 0,
  };
  readonly #controller = new AbortController();
  readonly #onStop: (resource: BudgetResource) => unknown;

  constructor(
    limits: BudgetLimits,
    onStop: (resource: BudgetResource) => unknown = () => undefined,
  ) {
    for (const resource of RESOURCES) {
      const limit = limits[resource];
      if (limit !== null && !(limit >= 0 && Number.isFinite(limit))) {
        throw new RangeError(`${resource} limit is not a usable number`);
      }
    }
    // A copy, so that changing the caller's object cannot lift a cap.
    this.#limits = { ...limits };
    this.#onStop = onStop;
  }

  /** Aborts when the budget stops. Pass it to running work. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Amounts used or reserved so far. The cost is null once part of it is unknown. */
  get held(): Amounts {
    return { ...this.#held, costMicros: this.#unpriced > 0 ? null : this.#held.costMicros };
  }

  stop(resource: BudgetResource): void {
    if (this.signal.aborted) return;
    this.#controller.abort(new BudgetExhausted(resource));
    // The budget has stopped either way. A finished result must not be lost to its alert.
    void (async () => {
      await this.#onStop(resource);
    })().catch(() => undefined);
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
    if (worstCase.costMicros === null) this.#unpriced++;
    let open = true;
    return {
      settle: (actual) => {
        if (!open) return;
        for (const resource of RESOURCES) {
          const used = actual[resource] ?? 0;
          if (!(used >= 0 && Number.isFinite(used))) {
            throw new RangeError(`${resource} use is not a usable number`);
          }
        }
        open = false;
        if (worstCase.costMicros === null && typeof actual.costMicros === "number") {
          this.#unpriced--;
        }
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

/** The most tokens one attempt can use. Vectors apply the context limit to each item. */
function tokensPerAttempt({ input, contextLimit }: GatewayRequest): number {
  if (input.operation === "embed") return contextLimit * input.inputs.length;
  if (input.operation === "rerank") return contextLimit * input.documents.length;
  return contextLimit;
}

/**
 * Tokens to charge for one attempt. Vectors have no output, so their input count is complete.
 * When a chat reports only part of its use, that part can raise the charge but not lower it.
 */
function tokensUsed({ output, usage, promptTokens }: GatewayResult, reserved: number): number {
  const { outputTokens } = usage;
  // The gateway counted the prompt before running it. A runtime cannot claim fewer.
  const counted = promptTokens.method === "exact" ? promptTokens.count : null;
  const inputTokens = usage.inputTokens === null ? null : Math.max(usage.inputTokens, counted ?? 0);
  const known = (inputTokens ?? 0) + (outputTokens ?? 0);
  const complete = inputTokens !== null && (outputTokens !== null || output.kind !== "text");
  return complete ? known : Math.max(known, reserved);
}

/**
 * Runs a gateway request inside a budget. The reservation covers every allowed attempt. A
 * failed request is charged in full because its real use is not known, and more than that if
 * the runtime reported more.
 */
export async function runWithinBudget(
  gateway: Gateway,
  budget: Budget,
  request: GatewayRequest,
  costOf: (busyMs: number) => number | null = () => null,
): Promise<GatewayResult> {
  const { maxAttempts } = request.budget;
  const perAttempt = tokensPerAttempt(request);
  const reservation = budget.reserve({
    requests: 1,
    tokens: perAttempt * maxAttempts,
    busyMs: request.deadlineMs,
    costMicros: costOf(request.deadlineMs),
  });
  const settleInFull = (attempts: readonly Attempt[]) => {
    const tokens = attempts
      .filter(({ outcome }) => outcome !== "context_overflow" && outcome !== "policy_denied")
      .reduce((n, attempt) => n + Math.max(perAttempt, attempt.reportedTokens ?? 0), 0);
    reservation.settle({ tokens: Math.max(tokens, perAttempt * maxAttempts) });
  };
  let result: GatewayResult;
  try {
    result = await gateway.run(request, budget.signal);
  } catch (error) {
    settleInFull(error instanceof GatewayError ? error.attempts : []);
    throw error;
  }
  // Only a single attempt has fully known use.
  if (result.attempts.length === 1) {
    let cost: number | null = null;
    try {
      cost = costOf(result.timing.totalMs);
    } catch {
      // Handled like any other rate that cannot be used.
    }
    reservation.settle({
      busyMs: result.timing.totalMs,
      // A rate that fails now must not lose a finished result. It is charged as reserved.
      costMicros: cost !== null && cost >= 0 && Number.isFinite(cost) ? cost : null,
      tokens: tokensUsed(result, perAttempt),
    });
  } else settleInFull(result.attempts);
  return result;
}
