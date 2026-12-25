/**
 * What to do to a request. A change takes effect under `commit_then_*` and when only its answer
 * is damaged or slow. Under every other fault, state stays as it was.
 */
export type Fault =
  // The provider refuses.
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "not_found" }
  | { readonly kind: "conflict" }
  | {
      readonly kind: "rate_limited";
      /** `null` leaves the header out. A string is sent as it is, for dates and nonsense. */
      readonly retryAfter: number | string | null;
    }
  | { readonly kind: "server_error"; readonly status: 500 | 502 | 503 | 504 }
  // The response is broken.
  | { readonly kind: "html_error"; readonly status: number }
  | { readonly kind: "truncated_body" }
  | { readonly kind: "empty_body" }
  | { readonly kind: "wrong_shape" }
  | { readonly kind: "success_false" }
  | { readonly kind: "oversized_body"; readonly bytes: number }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "unknown_field" }
  // No response arrives.
  | { readonly kind: "connection_reset" }
  | { readonly kind: "stalled" }
  | { readonly kind: "commit_then_timeout" }
  | { readonly kind: "commit_then_reset" }
  | { readonly kind: "commit_then_error"; readonly status: 500 | 502 | 503 | 504 }
  // The answer is late, old or incomplete.
  | { readonly kind: "slow"; readonly milliseconds: number }
  | { readonly kind: "stale_read"; readonly milliseconds: number }
  | { readonly kind: "duplicate_page" }
  | { readonly kind: "cursor_cycle" }
  | { readonly kind: "missing_items"; readonly count: number }
  | { readonly kind: "graphql_partial" }
  | { readonly kind: "graphql_budget" }
  // The provider answers with another account's data. A connector must not pass it on.
  | { readonly kind: "foreign_data" };

export interface FaultRule {
  readonly fault: Fault;
  /** The mock's own operation name, such as `dns.records.list`. */
  readonly operation?: string;
  readonly path?: string;
  /** Matching requests to let through first. */
  readonly skip?: number;
  /** Matching requests to affect. The default is one. `Infinity` affects them all. */
  readonly times?: number;
}

export class FaultPlan {
  readonly #rules: { readonly rule: FaultRule; skip: number; left: number; used: number }[] = [];

  add(rule: FaultRule): void {
    const skip = rule.skip ?? 0;
    const left = rule.times ?? 1;
    if (skip < 0 || left < 1) throw new RangeError("a fault must affect at least one request");
    this.#rules.push({ rule, skip, left, used: 0 });
  }

  take(operation: string, path: string): Fault | undefined {
    for (const entry of this.#rules) {
      const { rule } = entry;
      if (rule.operation !== undefined && rule.operation !== operation) continue;
      if (rule.path !== undefined && rule.path !== path) continue;
      if (entry.left === 0) continue;
      if (entry.skip > 0) {
        entry.skip -= 1;
        continue;
      }
      entry.left -= 1;
      entry.used += 1;
      return rule.fault;
    }
    return undefined;
  }

  /** Rules that never fired. A test that planned a fault and never met it has proved nothing. */
  unused(): readonly string[] {
    return this.#rules
      .filter((entry) => entry.used === 0)
      .map(({ rule }) => `${rule.fault.kind} on ${rule.operation ?? rule.path ?? "any"}`);
  }
}
