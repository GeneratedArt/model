import type { Usage } from "./types.ts";

export type GatewayErrorCode =
  | "invalid_request"
  | "policy_denied"
  | "no_route"
  | "unknown_tool"
  | "context_overflow"
  | "overloaded"
  | "deadline_exceeded"
  | "cancelled"
  | "model_unavailable"
  | "stream_interrupted"
  | "adapter_failure"
  | "malformed_response"
  | "output_limit"
  | "invalid_tool_call";

export interface Attempt {
  readonly modelId: string;
  readonly outcome: "ok" | GatewayErrorCode;
  /** Input and output tokens as the runtime reported them, also when it failed. Null if it did not. */
  readonly reportedTokens: number | null;
}

export interface Rejection {
  readonly modelId: string;
  readonly reason: string;
}

/** Messages and details name rules and model IDs. They never contain prompt or output text. */
export class GatewayError extends Error {
  override readonly name = "GatewayError";
  readonly code: GatewayErrorCode;
  readonly reason: string;
  readonly rejections: readonly Rejection[];
  attempts: readonly Attempt[] = [];

  constructor(code: GatewayErrorCode, reason: string, rejections: readonly Rejection[] = []) {
    super(`${code}: ${reason}`);
    this.code = code;
    this.reason = reason;
    this.rejections = rejections;
  }
}

/** The only failure an adapter should raise. Anything else is a non-retryable fault. */
export class AdapterError extends Error {
  override readonly name = "AdapterError";
  readonly kind: "unavailable" | "transient" | "rejected" | "malformed" | "interrupted";
  /** Set when the runtime reported its use before the failure. */
  readonly usage: Usage | null;
  constructor(kind: AdapterError["kind"], reason: string, usage: Usage | null = null) {
    super(`${kind}: ${reason}`);
    this.kind = kind;
    this.usage = usage;
  }
}
