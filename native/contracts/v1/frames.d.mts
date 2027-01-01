interface Header {
  readonly protocol_version: 1;
  readonly request_id: string;
}

export interface Identity {
  readonly adapter_id: string;
  readonly model_id: string;
  readonly revision: string;
  readonly artifact_digest: string;
  readonly tokenizer_digest: string;
}

export type NativeError =
  | "invalid_frame"
  | "unavailable"
  | "artifact_mismatch"
  | "context_overflow"
  | "deadline"
  | "cancelled"
  | "overloaded"
  | "worker_failure";

export interface Invocation extends Header {
  readonly type: "invoke";
  readonly identity: Identity;
  readonly deadline_ms: number;
  readonly context_limit: number;
  readonly max_output_tokens: number;
  readonly operation: "generate";
  readonly messages: readonly { readonly role: string; readonly content: string }[];
}

export type Frame =
  | Invocation
  | (Header & { readonly type: "probe" | "cancel" })
  | (Header & {
      readonly type: "capabilities";
      readonly backend: string;
      readonly status: "synthetic" | "unavailable";
      readonly devices: readonly ("cpu" | "metal" | "cuda")[];
    })
  | (Header & { readonly type: "chunk"; readonly sequence: number; readonly text: string })
  | (Header & {
      readonly type: "result";
      readonly finish: "stop" | "length" | "refusal";
      readonly evidence_class: "synthetic" | "observed";
      readonly usage: {
        readonly input_tokens: number | null;
        readonly output_tokens: number | null;
      };
      readonly latency: { readonly first_token_ms: number | null; readonly elapsed_ms: number };
    })
  | (Header & { readonly type: "error"; readonly code: NativeError });

export function decode(wire: Uint8Array): Frame;
export function encode(value: Frame): Uint8Array;
