import type { MockViolation } from "./ports.ts";

/** What one request did. It holds aliases and digests, never a credential or a payload. */
export interface RecordedRequest {
  readonly sequence: number;
  readonly startedAt: number;
  endedAt: number | null;
  readonly claimedOperation: string;
  operation: string | null;
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly bodyDigest: string | null;
  credential: { readonly alias: string; readonly generation: number } | null;
  /** The alias of the account the request reached, once it is known. */
  account: string | null;
  mutation: boolean;
  /** Provider state changed. Always known here, even when the caller got no response. */
  committed: boolean;
  fault: string | null;
  outcome: "pending" | "responded" | "no_response" | "violation";
  status: number | null;
  responseBytes: number;
}

export class Recorder {
  readonly #requests: RecordedRequest[] = [];
  readonly #violations: MockViolation[] = [];

  add(request: RecordedRequest): void {
    this.#requests.push(request);
  }

  violate(violation: MockViolation): void {
    this.#violations.push(violation);
  }

  get requests(): readonly Readonly<RecordedRequest>[] {
    return this.#requests;
  }

  get violations(): readonly MockViolation[] {
    return this.#violations;
  }

  /** Requests that changed provider state. */
  get commits(): readonly Readonly<RecordedRequest>[] {
    return this.#requests.filter((request) => request.committed);
  }

  count(operation: string): number {
    return this.#requests.filter((request) => request.operation === operation).length;
  }
}
