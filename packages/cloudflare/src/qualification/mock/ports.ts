import type { Json } from "./json.ts";

/**
 * The seam between a connector and the network. An adapter that takes a `Transport` runs unchanged
 * against this mock. Paths are relative to the API base and already filled in.
 */
export interface TransportRequest {
  /** What the caller believes it is calling. Recorded, never used to choose the response. */
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: Json | undefined;
  /** The full header value. The recorder keeps the credential's alias, never this text. */
  readonly authorization: string | undefined;
  /** `rest` also serves `/graphql`. `s3` is the object store endpoint of one account. */
  readonly origin?: "rest" | "s3";
  /** Needed for `s3`, where the account is in the host name. */
  readonly accountId?: string;
}

export interface TransportResponse {
  readonly status: number;
  /** Header names are lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface Transport {
  send(
    request: TransportRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<TransportResponse>;
}

export interface Clock {
  /** Milliseconds since the start of the run. Never goes back. */
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

/** Returns numbers from 0 up to, but not including, 1. */
export type Random = () => number;

/** No response arrived. `committed` is deliberately absent: a real caller cannot know it either. */
export class NoResponseError extends Error {
  readonly code: "connection_reset" | "timeout" | "aborted";
  constructor(code: "connection_reset" | "timeout" | "aborted") {
    super(`no response: ${code}`);
    this.name = "NoResponseError";
    this.code = code;
  }
}

/** The caller broke the contract of the test environment. This is never a provider response. */
export class MockViolation extends Error {
  readonly rule: string;
  readonly location: string;
  constructor(rule: string, location: string) {
    super(`${rule} at ${location}`);
    this.name = "MockViolation";
    this.rule = rule;
    this.location = location;
  }
}
