import type { Classification, Role, Sha256 } from "@generatedart/contracts";
import type { Attempt, Rejection } from "./errors.ts";

export const ROUTES = [
  "code",
  "research",
  "reasoning",
  "creative_code",
  "shader",
  "vision",
  "embedding",
  "reranking",
] as const;
export type Route = (typeof ROUTES)[number];

export type Operation = "generate" | "propose_tool" | "inspect_image" | "embed" | "rerank";

/** What each route is for. Only the vision route ever carries an image. */
export const ROUTE_OPERATIONS: Readonly<Record<Route, readonly Operation[]>> = {
  code: ["generate", "propose_tool"],
  research: ["generate", "propose_tool"],
  reasoning: ["generate", "propose_tool"],
  creative_code: ["generate", "propose_tool"],
  shader: ["generate", "propose_tool"],
  vision: ["inspect_image"],
  embedding: ["embed"],
  reranking: ["rerank"],
};

export interface ModelRights {
  /** SPDX identifier, or `LicenseRef-…` for a custom licence. */
  readonly license: string;
  /** Only `verified` models run. A published licence is not verification. */
  readonly status: "verified" | "unverified" | "revoked";
  readonly permittedPurposes: readonly string[];
  /** Digest of the evidence or decision behind `status`. */
  readonly basis: Sha256 | null;
  /** UTC instant after which the grant no longer applies. */
  readonly expiresAt: string | null;
}

export interface ModelDescriptor {
  readonly id: string;
  readonly adapterId: string;
  /** Name the runtime knows the model by. */
  readonly runtimeName: string;
  readonly revision: string;
  readonly weightsDigest: Sha256 | null;
  readonly tokenizer: string;
  readonly quantization: string;
  readonly operations: readonly Operation[];
  readonly routes: readonly Route[];
  /** The context the runtime is configured for, not the model's advertised maximum. */
  readonly contextTokens: number;
  readonly maxOutputTokens: number;
  /** Most tokens one image can take, or null if unknown. Used when there is no exact count. */
  readonly imageTokens: number | null;
  readonly maxClassification: Classification;
  readonly rights: ModelRights;
  readonly enabled: boolean;
}

export interface Message {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
}

export interface ImageInput {
  readonly mediaType: "image/png" | "image/jpeg";
  readonly bytes: Uint8Array;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the arguments. Must describe a closed object. */
  readonly parameters: Readonly<Record<string, unknown>>;
}

export type OperationInput =
  | { readonly operation: "generate"; readonly messages: readonly Message[] }
  | {
      readonly operation: "propose_tool";
      readonly messages: readonly Message[];
      /** Names from the gateway's tool registry. */
      readonly tools: readonly string[];
    }
  | {
      readonly operation: "inspect_image";
      readonly messages: readonly Message[];
      readonly images: readonly ImageInput[];
    }
  | { readonly operation: "embed"; readonly inputs: readonly string[] }
  | { readonly operation: "rerank"; readonly query: string; readonly documents: readonly string[] };

export interface GatewayRequest {
  readonly project: string;
  readonly principal: { readonly id: string; readonly role: Role };
  readonly classification: Classification;
  readonly purpose: string;
  readonly route: Route;
  readonly input: OperationInput;
  /** Input plus reserved output may not exceed this, whatever the model supports. */
  readonly contextLimit: number;
  /** Covers queueing, counting and every attempt. */
  readonly deadlineMs: number;
  readonly budget: { readonly maxOutputTokens: number; readonly maxAttempts: number };
  readonly sampling?: { readonly temperature?: number; readonly seed?: number };
}

export interface PolicyQuery {
  readonly principal: { readonly id: string; readonly role: Role };
  readonly operation: "model.invoke" | "model.invoke_hosted" | "tool.propose";
  readonly resource: string;
  readonly project: string;
  readonly classification: Classification;
  readonly purpose: string;
}

export interface PolicyDecision {
  readonly allow: boolean;
  readonly reason: string;
  readonly policyVersion: string;
}

export type PolicyPort = (query: PolicyQuery) => PolicyDecision;

/** A host-owned check of current model and process identity. It receives no request content. */
export interface LocalTrustQuery {
  readonly adapterId: string;
  readonly runtime: string;
  readonly model: Pick<
    ModelDescriptor,
    "id" | "revision" | "weightsDigest" | "tokenizer" | "quantization"
  >;
  readonly stage: "count" | "invoke";
}

export type LocalTrustPort = (query: LocalTrustQuery) => boolean;

export interface RoutePolicy {
  readonly route: Route;
  /** Candidates in order of preference. Models not listed here are never used. */
  readonly models: readonly string[];
  /**
   * Whether a later model may serve when an earlier one cannot, for any reason: rights,
   * policy, a prompt that is too long, or a runtime failure. If false, only the first counts.
   */
  readonly fallback: boolean;
}

export interface Usage {
  /** Null when the runtime did not report it, or reported an impossible zero. Never estimated. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

export interface ProposedCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export type OperationOutput =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly finish: "stop" | "length" | "refusal";
      /** Validated proposals. The gateway never executes them. */
      readonly proposedCalls: readonly ProposedCall[];
    }
  | { readonly kind: "embeddings"; readonly vectors: readonly (readonly number[])[] }
  /** One score per input document, in input order. */
  | { readonly kind: "scores"; readonly scores: readonly number[] };

export interface GatewayResult {
  readonly model: Pick<
    ModelDescriptor,
    "id" | "revision" | "weightsDigest" | "tokenizer" | "quantization"
  >;
  /** The adapter's `runtime`. */
  readonly runtime: string;
  readonly output: OperationOutput;
  /** Of the successful attempt. */
  readonly usage: Usage;
  readonly promptTokens: { readonly count: number; readonly method: "exact" | "upper_bound" };
  readonly timing: Timing;
  readonly attempts: readonly Attempt[];
  /**
   * Listed models that could not serve, and why. With `fallback`, this shows that a preferred
   * model was passed over, for example a local one whose rights ended.
   */
  readonly rejections: readonly Rejection[];
  readonly evidenceClass: "synthetic" | "observed";
  readonly policyVersion: string;
}

export interface Timing {
  readonly queueMs: number;
  /** From dispatch of the successful attempt to its first output. Null when not streamed. */
  readonly firstTokenMs: number | null;
  /** From dispatch of the successful attempt to its end. */
  readonly runMs: number;
  /** From acceptance of the request, including failed attempts. */
  readonly totalMs: number;
}

/** Emitted once per well-formed request, success or failure. Contains no content and no free text. */
export interface GatewayEvent {
  readonly outcome: "ok" | Attempt["outcome"];
  readonly reason: string | null;
  readonly route: Route;
  readonly operation: Operation;
  readonly classification: Classification;
  readonly modelId: string | null;
  readonly modelRevision: string | null;
  readonly adapterId: string | null;
  readonly evidenceClass: "synthetic" | "observed" | null;
  readonly refused: boolean;
  /** Across all attempts, so unknown once an attempt failed after it was dispatched. */
  readonly usage: Usage;
  readonly timing: Timing | null;
  readonly totalMs: number;
  /** Time a runtime slot was held across all attempts, successful or not. */
  readonly busyMs: number;
  readonly attempts: number;
}

// Adapter side

export type AdapterEvent =
  | { readonly type: "text"; readonly text: string }
  /** Output that is not part of the answer, such as reasoning. Marks progress only. */
  | { readonly type: "progress" }
  | { readonly type: "tool_call"; readonly name: string; readonly argumentsJson: string }
  | ({ readonly type: "usage" } & Usage)
  /** Required. A stream that ends without it was interrupted. */
  | { readonly type: "done"; readonly finish: "stop" | "length" | "refusal" };

export interface ChatCall {
  readonly model: ModelDescriptor;
  readonly messages: readonly Message[];
  readonly images: readonly ImageInput[];
  readonly tools: readonly ToolDefinition[];
  readonly maxOutputTokens: number;
  readonly temperature: number | null;
  readonly seed: number | null;
}

export interface ModelAdapter {
  readonly id: string;
  /** Where inference happens, which a loopback address alone does not establish. */
  readonly hosting: "in_process" | "loopback" | "hosted";
  /** The software behind the adapter, such as `llama.cpp`, as the operator configured it. */
  readonly runtime: string;
  readonly synthetic: boolean;
  readonly concurrency: number;
  chat(call: ChatCall, signal: AbortSignal): AsyncIterable<AdapterEvent>;
  embed(
    model: ModelDescriptor,
    inputs: readonly string[],
    signal: AbortSignal,
  ): Promise<{ vectors: number[][]; usage: Usage }>;
  rerank(
    model: ModelDescriptor,
    query: string,
    documents: readonly string[],
    signal: AbortSignal,
  ): Promise<{ scores: number[]; usage: Usage }>;
  /** Exact prompt tokens including the chat template, or null if the runtime cannot say. */
  countTokens(call: ChatCall, signal: AbortSignal): Promise<number | null>;
}
