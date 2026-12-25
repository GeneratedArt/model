import { isTimestamp } from "@generatedart/contracts";
import {
  ConnectorError,
  ERROR_CODES,
  ERROR_STATUS,
  type ErrorCode,
  type OutcomeStatus,
} from "./errors.ts";
import { CONTRACT_VERSION, type Schema } from "./schema.ts";

export interface Coverage {
  /** True only when nothing that was asked for is missing. */
  readonly complete: boolean;
  /** Results seen. Null when unknown, which is not zero. */
  readonly items: number | null;
  readonly pages: number | null;
  /** What is missing, as rules or aliases. Empty when complete. */
  readonly missing: readonly string[];
}

export interface Provenance {
  readonly operationId: string;
  readonly operationVersion: number;
  /** Digest of the manifest that allowed the operation. Null for a local result. */
  readonly manifestDigest: string | null;
  readonly evidenceClass: "synthetic" | "observed";
  readonly observedAt: string;
  readonly coverage: Coverage;
  /** Requests sent to the provider, retries included. */
  readonly requests: number;
  readonly providerRequestId: string | null;
}

export interface OutcomeError {
  readonly code: ErrorCode;
  readonly reason: string;
  /** `after_reading` means a change is uncertain, so read the provider first. */
  readonly retry: "never" | "later" | "after_reading";
  readonly retryAfterMs: number | null;
}

interface Base {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly provenance: Provenance;
}

/**
 * What every operation returns. A missing part is an explicit null. Anything that is not `ok`
 * says why, and only `ok` and `partial` carry data.
 */
export type Outcome<T> =
  | (Base & {
      readonly status: "ok";
      readonly data: T;
      readonly error: null;
      readonly nextCursor: string | null;
    })
  | (Base & {
      readonly status: "partial";
      readonly data: T;
      readonly error: OutcomeError;
      readonly nextCursor: string | null;
    })
  | (Base & {
      readonly status: Exclude<OutcomeStatus, "ok" | "partial">;
      readonly data: null;
      readonly error: OutcomeError;
      readonly nextCursor: null;
    });

const RETRY: Partial<Record<ErrorCode, OutcomeError["retry"]>> = {
  rate_limited: "later",
  provider_unavailable: "later",
  network_failure: "later",
  credential_unavailable: "later",
  audit_unavailable: "later",
  deadline_exceeded: "later",
  mutation_uncertain: "after_reading",
};

const describe = ({ code, reason, retryAfterMs }: ConnectorError): OutcomeError => ({
  code,
  reason,
  retry: RETRY[code] ?? "never",
  retryAfterMs,
});

export function succeed<T>(
  data: T,
  provenance: Provenance,
  nextCursor: string | null = null,
): Outcome<T> {
  if (!provenance.coverage.complete) {
    throw new TypeError("an incomplete result is partial, not ok");
  }
  return {
    contractVersion: CONTRACT_VERSION,
    status: "ok",
    data,
    error: null,
    provenance,
    nextCursor,
  };
}

/** Data with something missing. `coverage` must say what. */
export function partial<T>(
  data: T,
  provenance: Provenance,
  reason: string,
  nextCursor: string | null = null,
): Outcome<T> {
  const { complete, missing } = provenance.coverage;
  if (complete || missing.length === 0)
    throw new TypeError("a partial result says what is missing");
  const error = describe(new ConnectorError("incomplete", reason));
  return {
    contractVersion: CONTRACT_VERSION,
    status: "partial",
    data,
    error,
    provenance,
    nextCursor,
  };
}

/** Turns any error into an outcome. An unexpected one is reported without its text. */
export function fail(error: unknown, provenance: Provenance): Outcome<never> {
  const known =
    error instanceof ConnectorError && error.code !== "incomplete"
      ? error
      : new ConnectorError("internal_error", "unexpected fault");
  return {
    contractVersion: CONTRACT_VERSION,
    status: ERROR_STATUS[known.code] as Exclude<OutcomeStatus, "ok" | "partial">,
    data: null,
    error: describe(known),
    provenance,
    nextCursor: null,
  };
}

const count = { type: "integer", minimum: 0 } as const;
const countOrNull = { type: ["integer", "null"], minimum: 0 } as const;
const textOrNull = { type: ["string", "null"], maxLength: 200 } as const;

/** The JSON Schema of an outcome whose data matches `data`, for tool output schemas. */
export function outcomeSchema(data: Schema): Schema {
  const error = {
    type: "object",
    additionalProperties: false,
    required: ["code", "reason", "retry", "retryAfterMs"],
    properties: {
      code: { enum: ERROR_CODES },
      reason: { type: "string", maxLength: 300 },
      retry: { enum: ["never", "later", "after_reading"] },
      retryAfterMs: countOrNull,
    },
  };
  const provenance = {
    type: "object",
    additionalProperties: false,
    required: [
      ...["operationId", "operationVersion", "manifestDigest", "evidenceClass", "observedAt"],
      ...["coverage", "requests", "providerRequestId"],
    ],
    properties: {
      operationId: { type: "string", maxLength: 80 },
      operationVersion: { type: "integer", minimum: 1 },
      manifestDigest: textOrNull,
      evidenceClass: { enum: ["synthetic", "observed"] },
      observedAt: { type: "string" },
      coverage: {
        type: "object",
        additionalProperties: false,
        required: ["complete", "items", "pages", "missing"],
        properties: {
          complete: { type: "boolean" },
          items: countOrNull,
          pages: countOrNull,
          missing: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 100 },
        },
      },
      requests: count,
      providerRequestId: textOrNull,
    },
  };
  const variant = (status: Schema, dataSchema: Schema, error: Schema, nextCursor: Schema) => ({
    type: "object",
    additionalProperties: false,
    required: ["contractVersion", "status", "data", "error", "provenance", "nextCursor"],
    properties: {
      contractVersion: { const: CONTRACT_VERSION },
      status,
      data: dataSchema,
      error,
      provenance,
      nextCursor,
    },
  });
  const nothing = { type: "null" };
  const cursor = { type: ["string", "null"], maxLength: 8192 };
  return {
    oneOf: [
      variant({ const: "ok" }, data, nothing, cursor),
      variant({ const: "partial" }, data, error, cursor),
      variant({ enum: ["denied", "unavailable", "failed", "unknown"] }, nothing, error, nothing),
    ],
  };
}

/** Reads an outcome that crossed a boundary. Its parts must agree with each other. */
export function parseOutcome<T>(value: unknown, check: (value: unknown) => Outcome<T>): Outcome<T> {
  const outcome = check(value);
  const { status, error, provenance } = outcome;
  const wrong = (reason: string) => new ConnectorError("malformed_response", reason);
  if (error !== null && ERROR_STATUS[error.code] !== status) {
    throw wrong("/status: does not follow from the error");
  }
  if (!isTimestamp(provenance.observedAt)) throw wrong("/provenance/observedAt: not an instant");
  const { complete, missing } = provenance.coverage;
  if (complete !== (missing.length === 0)) throw wrong("/provenance/coverage: contradicts itself");
  if ((status === "ok" && !complete) || (status === "partial" && complete)) {
    throw wrong("/provenance/coverage: contradicts the status");
  }
  return outcome;
}
