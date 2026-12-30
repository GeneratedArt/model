import type { Classification } from "@generatedart/contracts";
import { CLASSIFICATIONS } from "@generatedart/contracts";
import { type GatewayEvent, type Operation, type Route, ROUTES } from "@generatedart/gateway";

/**
 * One finished job. This is the complete list of what telemetry may hold. Durations are whole
 * microseconds so totals are exact. Null means not measured and is never read as zero.
 */
export interface Sample {
  readonly version: 1;
  /** UTC day only. */
  readonly day: string;
  readonly route: Route;
  readonly operation: Operation | "render";
  readonly workload: string;
  readonly device: string;
  readonly model: string | null;
  readonly classification: Classification;
  /** `first_run` includes loading and cache warm-up. */
  readonly phase: "first_run" | "steady";
  readonly evidenceClass: "synthetic" | "observed" | null;
  readonly outcome: string;
  readonly reason: string | null;
  readonly refused: boolean;
  readonly attempts: number;
  readonly queueUs: number | null;
  /** Dispatch to first output: transport, prefill and the first decode step together. */
  readonly firstTokenUs: number | null;
  readonly decodeUs: number | null;
  readonly renderUs: number | null;
  /** Time the device was held, including failed attempts. Costs are based on this. */
  readonly busyUs: number;
  readonly totalUs: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly peakMemoryBytes: number | null;
  /** Only from a meter. Never estimated from time or rated power. */
  readonly energyMillijoules: number | null;
}

/** Values that may appear in open-ended dimensions. Declared up front, which bounds them. */
export interface Dimensions {
  readonly workloads: readonly string[];
  readonly devices: readonly string[];
  /** `id@revision` */
  readonly models: readonly string[];
  readonly reasons: readonly string[];
}

export class TelemetryError extends Error {
  override readonly name = "TelemetryError";
  readonly field: string;
  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.field = field;
  }
}

const OPERATIONS = ["generate", "propose_tool", "inspect_image", "embed", "rerank", "render"];
export const OUTCOMES = [
  "ok",
  "invalid_request",
  "policy_denied",
  "no_route",
  "unknown_tool",
  "context_overflow",
  "overloaded",
  "deadline_exceeded",
  "cancelled",
  "model_unavailable",
  "stream_interrupted",
  "adapter_failure",
  "malformed_response",
  "output_limit",
  "invalid_tool_call",
  "budget_exhausted",
] as const satisfies readonly (GatewayEvent["outcome"] | "budget_exhausted")[];

const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const optional = (value: unknown) => value === null || count(value);

/** A real calendar day, written YYYY-MM-DD. */
export const isDay = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(v).toISOString().startsWith(v);

const FIELDS: Readonly<Record<keyof Sample, (value: unknown, allowed: Dimensions) => boolean>> = {
  version: (v) => v === 1,
  day: isDay,
  route: (v) => (ROUTES as readonly unknown[]).includes(v),
  operation: (v) => OPERATIONS.includes(v as string),
  workload: (v, allowed) => allowed.workloads.includes(v as string),
  device: (v, allowed) => allowed.devices.includes(v as string),
  model: (v, allowed) => v === null || allowed.models.includes(v as string),
  classification: (v) => (CLASSIFICATIONS as readonly unknown[]).includes(v),
  phase: (v) => v === "first_run" || v === "steady",
  evidenceClass: (v) => v === null || v === "synthetic" || v === "observed",
  outcome: (v) => (OUTCOMES as readonly unknown[]).includes(v),
  reason: (v, allowed) => v === null || v === "other" || allowed.reasons.includes(v as string),
  refused: (v) => typeof v === "boolean",
  attempts: count,
  queueUs: optional,
  firstTokenUs: optional,
  decodeUs: optional,
  renderUs: optional,
  busyUs: count,
  totalUs: count,
  inputTokens: optional,
  outputTokens: optional,
  peakMemoryBytes: optional,
  energyMillijoules: optional,
};

/** Accepts exactly the allowlisted fields and values. Errors name the field, not the value. */
export function validateSample(value: unknown, allowed: Dimensions): Sample {
  if (typeof value !== "object" || value === null) throw new TelemetryError("", "not an object");
  const unknown = Reflect.ownKeys(value).find((key) => !Object.hasOwn(FIELDS, key));
  if (unknown !== undefined) throw new TelemetryError("", "a field is not allowlisted");
  const fields: [string, unknown][] = [];
  for (const [field, accepts] of Object.entries(FIELDS)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TelemetryError(field, "value is missing or not allowed");
    }
    const fieldValue: unknown = descriptor.value;
    if (!accepts(fieldValue, allowed)) {
      throw new TelemetryError(field, "value is missing or not allowed");
    }
    fields.push([field, fieldValue]);
  }
  return Object.fromEntries(fields) as unknown as Sample;
}

export interface JobContext {
  readonly day: string;
  readonly workload: string;
  readonly device: string;
  readonly phase: Sample["phase"];
  readonly peakMemoryBytes?: number | null;
  readonly energyMillijoules?: number | null;
}

const micros = (ms: number) => Math.round(ms * 1000);

/** Reduces a gateway event to a sample. A reason outside the allowlist becomes `other`. */
export function sampleFromEvent(
  event: GatewayEvent,
  context: JobContext,
  allowed: Dimensions,
): Sample {
  const { timing } = event;
  const first = timing === null ? null : timing.firstTokenMs;
  return validateSample(
    {
      version: 1,
      day: context.day,
      route: event.route,
      operation: event.operation,
      workload: context.workload,
      device: context.device,
      model: event.modelId === null ? null : `${event.modelId}@${event.modelRevision ?? ""}`,
      classification: event.classification,
      phase: context.phase,
      evidenceClass: event.evidenceClass,
      outcome: event.outcome,
      reason:
        event.reason === null || allowed.reasons.includes(event.reason) ? event.reason : "other",
      refused: event.refused,
      attempts: event.attempts,
      queueUs: timing === null ? null : micros(timing.queueMs),
      firstTokenUs: first === null ? null : micros(first),
      decodeUs: timing === null || first === null ? null : micros(timing.runMs) - micros(first),
      renderUs: null,
      busyUs: micros(event.busyMs),
      totalUs: micros(event.totalMs),
      inputTokens: event.usage.inputTokens,
      outputTokens: event.usage.outputTokens,
      peakMemoryBytes: context.peakMemoryBytes ?? null,
      energyMillijoules: context.energyMillijoules ?? null,
    } satisfies Sample,
    allowed,
  );
}
