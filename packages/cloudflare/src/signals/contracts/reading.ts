import { structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  fail,
  partial,
  requireContext,
  succeed,
  type AliasDirectory,
  type Clock,
  type Context,
  type ErrorCode,
  type OperationCall,
  type OperationClient,
  type Outcome,
  type Provenance,
  type ResourceRef,
  type Schema,
} from "../../core/contracts/index.ts";
import { METRICS, parseSignal, type GapReason, type MetricKind, type Signal } from "./signal.ts";
import { toIso, toMs, type Window } from "./time.ts";

/** What a signal adapter needs. The client is the only way out. */
export interface SignalPorts {
  readonly client: OperationClient;
  readonly directory: AliasDirectory;
  readonly clock: Clock;
}

const GAPS: Partial<Record<ErrorCode, GapReason>> = {
  unauthorized: "denied",
  forbidden: "denied",
  policy_denied: "denied",
  cursor_invalid: "denied",
  operation_disabled: "not_certified",
  not_entitled: "not_entitled",
  not_found: "not_found",
  rate_limited: "rate_limited",
  deadline_exceeded: "deadline_exceeded",
  malformed_response: "malformed",
  response_too_large: "oversize",
};
export const gapOf = (code: ErrorCode): GapReason => GAPS[code] ?? "provider_error";

/** Where a value came from, kept with every signal. */
export interface Source {
  readonly receiptRef: Sha256;
  readonly observedAt: string;
  readonly evidenceClass: "synthetic" | "observed";
}

export type Reading<T> =
  | {
      readonly data: T;
      readonly gap: null;
      readonly source: Source;
      /** Something is missing from the data. Only for a read that takes such an answer. */
      readonly isCut: boolean;
      /** Where the rest of a list starts. */
      readonly cursor: string | null;
    }
  | { readonly data: null; readonly gap: GapReason; readonly source: Source };

export interface ReaderOptions {
  readonly operationId: string;
  /** Calls to the client this tool call may make. */
  readonly maxCalls: number;
}

/**
 * The reads of one tool call. It stops at the call budget and at the deadline, checks every
 * answer, and turns a failure into the reason for a gap.
 */
export class Reader {
  readonly context: Context;
  readonly #ports: SignalPorts;
  readonly #options: ReaderOptions;
  #calls = 0;
  #requests = 0;
  #synthetic = false;
  #providerRequestId: string | null = null;
  #firstError: ConnectorError | null = null;

  constructor(ports: SignalPorts, context: unknown, options: ReaderOptions) {
    this.context = requireContext(context);
    this.#ports = ports;
    this.#options = options;
  }

  get now(): number {
    return this.#ports.clock.now();
  }

  /** Provider IDs of a target. An alias outside the grant is refused before any request. */
  resolve(ref: Omit<ResourceRef, "environment">): {
    ref: ResourceRef;
    ids: Readonly<Record<string, string>>;
    grantRevision: string;
  } {
    const full = { ...ref, environment: this.context.environment };
    const target = this.#ports.directory.resolve(this.context, full);
    if (target === null) throw new ConnectorError("policy_denied", "alias is not granted");
    return { ref: full, ids: target.pathIds, grantRevision: target.grantRevision };
  }

  aliasOf(kind: ResourceRef["kind"], scopeAlias: string, providerId: string): string | null {
    const ref = this.#ports.directory.aliasOf(this.context, kind, scopeAlias, providerId);
    return ref?.alias ?? null;
  }

  async read<T>(
    call: OperationCall,
    decode: (data: unknown) => T,
    { takesPart = false } = {},
  ): Promise<Reading<T>> {
    if (this.now >= toMs(this.context.deadline)) {
      return this.#gap(new ConnectorError("deadline_exceeded", "no time left"));
    }
    if (this.#calls >= this.#options.maxCalls) {
      return { data: null, gap: "budget_exhausted", source: this.#source() };
    }
    this.#calls += 1;
    let outcome: Outcome<unknown>;
    try {
      outcome = await this.#ports.client.read<unknown>(this.context, call);
    } catch (error) {
      return this.#gap(
        error instanceof ConnectorError
          ? error
          : new ConnectorError("internal_error", "unexpected fault"),
      );
    }
    const { provenance, error } = outcome;
    if (Number.isSafeInteger(provenance.requests) && provenance.requests >= 0)
      this.#requests += provenance.requests;
    else return this.#rejectReading();
    if (provenance.operationId !== call.operationId) return this.#rejectReading();
    if (this.now >= toMs(this.context.deadline)) {
      this.#synthetic = true;
      return this.#gap(new ConnectorError("deadline_exceeded", "the answer arrived too late"));
    }
    this.#synthetic ||= provenance.evidenceClass === "synthetic";
    this.#providerRequestId = provenance.providerRequestId;
    const source = this.#source(provenance);
    if (outcome.data === null) {
      const { code, reason, retryAfterMs } = error ?? {
        ...{ code: "malformed_response" as const, reason: "no data", retryAfterMs: null },
      };
      return this.#gap(new ConnectorError(code, reason, retryAfterMs), source);
    }
    // A cut-off page or a partial GraphQL answer cannot be told apart from missing rows.
    const isCut = outcome.status === "partial";
    if (isCut && !takesPart) {
      this.#firstError ??= new ConnectorError("malformed_response", "the answer was partial");
      return { data: null, gap: "truncated", source };
    }
    try {
      const { nextCursor: cursor } = outcome;
      return { data: decode(outcome.data), gap: null, source, isCut, cursor };
    } catch (cause) {
      return this.#gap(
        cause instanceof ConnectorError
          ? cause
          : new ConnectorError("malformed_response", "not the documented shape"),
        source,
      );
    }
  }

  /** Counts the requests of another tool that this one used. */
  absorb({ provenance }: Outcome<unknown>): void {
    this.#requests += provenance.requests;
    this.#calls += provenance.coverage.pages ?? 0;
    this.#synthetic ||= provenance.evidenceClass === "synthetic";
  }

  /** The source of a statement that no request was made for. */
  local(): Source {
    return this.#source();
  }

  #source(provenance?: Provenance): Source {
    const { requestId } = this.context;
    return {
      receiptRef: structuredDigest("cloudflare/provenance/v1", {
        requestId,
        operationId: this.#options.operationId,
        provenance: provenance ?? null,
      }),
      observedAt: provenance?.observedAt ?? toIso(this.now),
      evidenceClass: provenance?.evidenceClass ?? "synthetic",
    };
  }

  #rejectReading(): Reading<never> {
    this.#synthetic = true;
    return this.#gap(
      new ConnectorError("malformed_response", "invalid provenance for the requested operation"),
    );
  }

  #gap(error: ConnectorError, source: Source = this.#source()): Reading<never> {
    this.#firstError ??= error;
    return { data: null, gap: gapOf(error.code), source };
  }

  #provenance(missing: readonly string[], items: number | null): Provenance {
    return {
      operationId: this.#options.operationId,
      operationVersion: 1,
      manifestDigest: null,
      // Without an answer there is nothing real to claim.
      evidenceClass: this.#synthetic || this.#requests === 0 ? "synthetic" : "observed",
      observedAt: toIso(this.now),
      coverage: { complete: missing.length === 0, items, pages: this.#calls, missing },
      requests: this.#requests,
      providerRequestId: this.#providerRequestId,
    };
  }

  /** `measured` is false when nothing at all was learned. Then the first error is the answer. */
  finish<T>(
    data: T,
    result: {
      readonly gaps: readonly string[];
      readonly items: number;
      readonly measured: boolean;
      readonly cursor?: string | null;
      /** For an earlier result that is shown again: when and from what it was made. */
      readonly from?: Pick<Provenance, "observedAt" | "evidenceClass">;
    },
  ): Outcome<T> {
    const missing = [...new Set(result.gaps)].sort().slice(0, 100);
    if (!result.measured && this.#firstError !== null) return this.fail(this.#firstError);
    const provenance = { ...this.#provenance(missing, result.items), ...result.from };
    return missing.length === 0
      ? succeed(data, provenance, result.cursor ?? null)
      : partial(data, provenance, "some of it could not be measured", result.cursor ?? null);
  }

  /** For a tool that has nothing to show after a failed read. */
  failFirst(): Outcome<never> {
    return this.fail(this.#firstError ?? new ConnectorError("deadline_exceeded", "no reads left"));
  }

  fail(error: unknown): Outcome<never> {
    return fail(error, this.#provenance(["everything"], null));
  }
}

/** Runs one tool. Every refusal and fault becomes an outcome. */
export async function runTool<A, T>(
  ports: SignalPorts,
  context: unknown,
  options: ReaderOptions & { readonly check: (args: unknown) => A },
  args: unknown,
  run: (reader: Reader, args: A) => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  // A context that the host did not make has no place to report to, so this throws.
  const reader = new Reader(ports, context, options);
  try {
    return await run(reader, options.check(args));
  } catch (error) {
    return reader.fail(error);
  }
}

export interface Measurement {
  readonly value: number | null;
  /** Null means complete. With a value it means partial. */
  readonly gap: GapReason | null;
  readonly sampling: Signal["sampling"];
}

export function toSignal(
  { projectKey, environment }: Context,
  kind: MetricKind,
  scopeAlias: string,
  { start, end }: Window,
  { value, gap, sampling }: Measurement,
  source: Source,
): Signal {
  return parseSignal({
    ...{ version: 1, project: projectKey, environment, kind, scopeAlias },
    ...{ windowStart: start, windowEnd: end, unit: METRICS[kind].unit, value, sampling },
    coverage: {
      state: value === null ? "none" : gap === null ? "complete" : "partial",
      reason: value === null ? (gap ?? "no_rows") : gap,
    },
    ...{ origin: "provider_metric", ...source },
  });
}

/** What is missing, for the coverage of an outcome. */
export const signalGaps = (signals: readonly Signal[]): string[] =>
  signals.flatMap(({ kind, coverage }) =>
    coverage.reason === null ? [] : [`${kind}: ${coverage.reason}`],
  );

export const isMeasured = (signals: readonly Signal[]): boolean =>
  signals.some(({ value }) => value !== null);

/** A check of a provider answer. Names the place and the rule and never the content. */
export const responseSchema = <T>(schema: Schema) => compileSchema<T>(schema, "malformed_response");

/** Keeps only the named fields, because providers add new ones without notice. */
export function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConnectorError("malformed_response", "not an object");
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    keys.filter((k) => Object.hasOwn(record, k)).map((k) => [k, record[k]]),
  );
}

export function listOf(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value)) throw new ConnectorError("malformed_response", "not a list");
  if (value.length > max) throw new ConnectorError("response_too_large", "too many rows");
  return value as unknown[];
}
