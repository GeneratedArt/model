/**
 * A task pairs a written contract with an oracle that never calls the reference
 * implementation it is judging. Oracles use exact vectors, closed forms or properties.
 */
export interface CheckResult {
  rule: string;
  ok: boolean;
  /** First counterexample. Null when the rule held. */
  detail: string | null;
}

export class Checks {
  readonly #results = new Map<string, CheckResult>();

  /** Repeated calls with one rule merge, keeping the first counterexample. */
  ok(rule: string, condition: boolean, detail: () => string = () => "violated"): void {
    const before = this.#results.get(rule);
    if (before === undefined) {
      this.#results.set(rule, { rule, ok: condition, detail: condition ? null : detail() });
    } else if (before.ok && !condition) {
      this.#results.set(rule, { rule, ok: false, detail: detail() });
    }
  }

  near(rule: string, actual: number, expected: number, tolerance: number): void {
    // Written so that NaN fails.
    this.ok(
      rule,
      Math.abs(actual - expected) <= tolerance,
      () => `${actual}, expected ${expected}`,
    );
  }

  equal(rule: string, actual: unknown, expected: unknown): void {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    this.ok(rule, a === b, () => `${a.slice(0, 80)}, expected ${b.slice(0, 80)}`);
  }

  /** The call must refuse its input rather than loop, crash later or return nonsense. */
  rejects(rule: string, call: () => unknown): void {
    let refused = false;
    try {
      call();
    } catch (error) {
      refused = error instanceof RangeError;
    }
    this.ok(rule, refused, () => "accepted an input outside the domain");
  }

  get results(): CheckResult[] {
    return [...this.#results.values()];
  }
}

export interface AlgorithmTask<C = never> {
  id: string;
  title: string;
  /** The signature and rules a candidate must meet. Shown to whoever writes one. */
  contract: string;
  reference: C;
  oracle: (candidate: C, checks: Checks, seeds: readonly number[]) => void;
  /** Present when a seed is part of the contract. Two seeds agree when their texts do. */
  sample?: (candidate: C, seed: number) => string;
  /** Wrong implementations, each of which the oracle must reject. */
  defects: Record<string, C>;
}

/** Erases the candidate type so tasks can share a list. The runner is the only caller. */
export type AnyTask = AlgorithmTask;
export const defineTask = <C>(task: AlgorithmTask<C>): AnyTask => task as unknown as AnyTask;
