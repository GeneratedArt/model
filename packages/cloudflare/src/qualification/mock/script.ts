import { type Json, canonical } from "./json.ts";
import {
  MockViolation,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from "./ports.ts";

export interface Step {
  readonly request: {
    readonly method: string;
    readonly path: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: Json;
  };
  readonly response: TransportResponse | Error;
}

/**
 * An exact script: these requests, in this order, and no others. Use it when a test must pin the
 * bytes of a response. Use `MockCloudflare` when it must pin behaviour.
 */
export class ScriptedTransport implements Transport {
  readonly #steps: readonly Step[];
  #position = 0;
  #failure: MockViolation | undefined;

  constructor(steps: readonly Step[]) {
    this.#steps = steps;
  }

  send(request: TransportRequest): Promise<TransportResponse> {
    const step = this.#steps[this.#position];
    this.#position += 1;
    const wrong = step === undefined ? "extra request" : difference(step, request);
    if (step === undefined || wrong !== undefined) {
      this.#failure = new MockViolation("script_mismatch", wrong ?? "request");
      return Promise.reject(this.#failure);
    }
    const { response } = step;
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  }

  /** Throw unless every step was used and no request differed. */
  verify(): void {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#position < this.#steps.length) {
      throw new MockViolation("script_unfinished", `step ${String(this.#position + 1)}`);
    }
  }
}

function difference({ request: wanted }: Step, given: TransportRequest): string | undefined {
  if (given.method !== wanted.method) return "method";
  if (given.path !== wanted.path) return "path";
  if (canonical({ ...given.query }) !== canonical({ ...(wanted.query ?? {}) })) return "query";
  if (canonical(given.body ?? null) !== canonical(wanted.body ?? null)) return "body";
  return undefined;
}
