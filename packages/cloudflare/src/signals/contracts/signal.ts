import { isTimestamp, structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  ENVIRONMENTS,
  isAlias,
  type Environment,
  type Schema,
} from "../../core/contracts/index.ts";
import { toMs, type Window } from "./time.ts";

/**
 * Every metric, its one unit, and how adjacent windows combine. Only `sum` adds up over time.
 * `mean` and `quantile` would need weights that a signal does not carry. `point` holds at one
 * instant.
 */
export const METRICS = {
  "worker.requests": { unit: "count", combine: "sum" },
  "worker.errors": { unit: "count", combine: "sum" },
  "worker.cpu_p50": { unit: "microseconds", combine: "quantile" },
  "worker.cpu_p99": { unit: "microseconds", combine: "quantile" },
  "worker.http_5xx": { unit: "count", combine: "sum" },
  "queue.written": { unit: "count", combine: "sum" },
  "queue.consumed": { unit: "count", combine: "sum" },
  "queue.dead_lettered": { unit: "count", combine: "sum" },
  "queue.delivery_failed": { unit: "count", combine: "sum" },
  "queue.lag": { unit: "milliseconds", combine: "mean" },
  "queue.backlog": { unit: "messages", combine: "mean" },
  "queue.concurrency": { unit: "consumers", combine: "mean" },
  "queue.backlog_now": { unit: "messages", combine: "point" },
  "queue.oldest_message_age": { unit: "milliseconds", combine: "point" },
  "zone.requests": { unit: "count", combine: "sum" },
  "zone.http_5xx": { unit: "count", combine: "sum" },
  "health.checks": { unit: "checks", combine: "point" },
  "health.checks_unhealthy": { unit: "checks", combine: "point" },
  "log.events": { unit: "count", combine: "sum" },
  "log.errors": { unit: "count", combine: "sum" },
  "log.render_timeout": { unit: "count", combine: "sum" },
  "log.storage_write_failed": { unit: "count", combine: "sum" },
  "security.events": { unit: "count", combine: "sum" },
  "ci.job_failed": { unit: "count", combine: "sum" },
  "cost.metered": { unit: "nano_usd", combine: "sum" },
  "cost.inference_estimate": { unit: "nano_usd", combine: "sum" },
} as const satisfies Record<
  string,
  { unit: string; combine: "sum" | "mean" | "quantile" | "point" }
>;

export type MetricKind = keyof typeof METRICS;
export type Unit = (typeof METRICS)[MetricKind]["unit"];
export const METRIC_KINDS = Object.keys(METRICS) as MetricKind[];

/** Why a window has no value, or a value for only part of it. */
export const GAP_REASONS = [
  "no_rows",
  "settling",
  "retention",
  "sampled_variation",
  "truncated",
  "conflict",
  "budget_exhausted",
  "deadline_exceeded",
  "denied",
  "not_entitled",
  "unsupported",
  "schema_drift",
  "scope_mismatch",
  "malformed",
  "oversize",
  "rate_limited",
  "provider_error",
  "not_found",
  "not_certified",
  "inconclusive",
  "unpriced",
] as const;
export type GapReason = (typeof GAP_REASONS)[number];

/** Provider metrics, CI receipts and local estimates are never added to each other. */
export const ORIGINS = ["provider_metric", "ci_receipt", "local_estimate"] as const;
export type Origin = (typeof ORIGINS)[number];

export interface Sampling {
  readonly method: "none" | "adaptive" | "head" | "unknown";
  /** One stored event stands for this many. Null when the provider did not say. */
  readonly interval: number | null;
}

export interface SignalCoverage {
  readonly state: "complete" | "partial" | "none";
  /** Null exactly when complete. */
  readonly reason: GapReason | null;
}

export interface Signal {
  readonly version: 1;
  readonly project: string;
  readonly environment: Environment;
  readonly kind: MetricKind;
  /** Alias of the worker, queue, zone, account or job the value is about. */
  readonly scopeAlias: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly unit: Unit;
  /** Null means not measured. Zero is a measurement. */
  readonly value: number | null;
  readonly sampling: Sampling;
  readonly coverage: SignalCoverage;
  readonly observedAt: string;
  /** A receipt ID, or the digest of the provenance of the outcome that carried the value. */
  readonly receiptRef: string;
  readonly origin: Origin;
  readonly evidenceClass: "synthetic" | "observed";
}

export const PROJECT_SCHEMA = { type: "string", pattern: "^[a-z][a-z0-9-]{0,62}$" } as const;
export const DIGEST_SCHEMA = { type: "string", pattern: "^sha256:[a-f0-9]{64}$" } as const;
export const RECEIPT_REF_SCHEMA = {
  type: "string",
  pattern: "^(rcp_[a-z0-9][a-z0-9-]{1,62}[a-z0-9]|sha256:[a-f0-9]{64})$",
} as const;
export const EVIDENCE_CLASS_SCHEMA = { enum: ["synthetic", "observed"] } as const;

export const SIGNAL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    ...["version", "project", "environment", "kind", "scopeAlias", "windowStart", "windowEnd"],
    ...["unit", "value", "sampling", "coverage", "observedAt", "receiptRef", "origin"],
    "evidenceClass",
  ],
  properties: {
    version: { const: 1 },
    project: PROJECT_SCHEMA,
    environment: { enum: [...ENVIRONMENTS] },
    kind: { enum: METRIC_KINDS },
    scopeAlias: ALIAS_SCHEMA,
    windowStart: { type: "string" },
    windowEnd: { type: "string" },
    unit: { enum: [...new Set(Object.values(METRICS).map(({ unit }) => unit))] },
    value: { type: ["number", "null"] },
    sampling: {
      type: "object",
      additionalProperties: false,
      required: ["method", "interval"],
      properties: {
        method: { enum: ["none", "adaptive", "head", "unknown"] },
        interval: { type: ["number", "null"], minimum: 1 },
      },
    },
    coverage: {
      type: "object",
      additionalProperties: false,
      required: ["state", "reason"],
      properties: {
        state: { enum: ["complete", "partial", "none"] },
        reason: { enum: [...GAP_REASONS, null] },
      },
    },
    observedAt: { type: "string" },
    receiptRef: RECEIPT_REF_SCHEMA,
    origin: { enum: [...ORIGINS] },
    evidenceClass: EVIDENCE_CLASS_SCHEMA,
  },
} satisfies Schema;
const check = compileSchema<Signal>(SIGNAL_SCHEMA);

const WHOLE = new Set<Unit>(["count", "checks", "nano_usd"]);

/** Checks the shape and that the fields agree with each other. */
export function parseSignal(value: unknown): Signal {
  const signal = check(value);
  const { state, reason } = signal.coverage;
  const { method, interval } = signal.sampling;
  const refuseIf = (wrong: boolean, rule: string) => {
    if (wrong) throw new ConnectorError("invalid_request", rule);
  };
  refuseIf(!isAlias(signal.scopeAlias), "/scopeAlias: looks like a provider ID");
  for (const key of ["windowStart", "windowEnd", "observedAt"] as const) {
    refuseIf(!isTimestamp(signal[key]), `/${key}: not a UTC instant`);
  }
  refuseIf(signal.unit !== METRICS[signal.kind].unit, "/unit: not the unit of this metric");
  refuseIf(
    toMs(signal.windowEnd) <= toMs(signal.windowStart),
    "/windowEnd: not after the start of the window",
  );
  refuseIf(
    (signal.value === null) !== (state === "none"),
    "/value: null exactly when nothing was covered",
  );
  refuseIf(
    (reason === null) !== (state === "complete"),
    "/coverage/reason: null exactly when complete",
  );
  refuseIf(
    state === "complete" && toMs(signal.observedAt) < toMs(signal.windowEnd),
    "/coverage/state: the window had not ended",
  );
  refuseIf(method === "none" && interval !== 1, "/sampling/interval: one when unsampled");
  if (signal.value !== null) {
    // A cost can be a correction. Nothing else is ever below zero.
    refuseIf(signal.value < 0 && signal.kind !== "cost.metered", "/value: below zero");
    refuseIf(
      WHOLE.has(signal.unit) && !Number.isSafeInteger(signal.value),
      "/value: not a whole number",
    );
  }
  return signal;
}

export const signalDigest = (signal: Signal): Sha256 =>
  structuredDigest("cloudflare/signal/v1", signal);

/** Two signals with the same key describe the same quantity over the same window. */
export const signalKey = (s: Signal): string =>
  [s.project, s.environment, s.origin, s.kind, s.scopeAlias, s.windowStart, s.windowEnd].join("|");

/** Age counts from the end of the window, so reading old data again does not make it new. */
export function freshness(
  signal: Signal,
  nowMs: number,
  maxAgeMs: number,
  skewMs = 60_000,
): "fresh" | "stale" | "from_future" {
  if (toMs(signal.observedAt) > nowMs + skewMs) return "from_future";
  return nowMs - toMs(signal.windowEnd) > maxAgeMs ? "stale" : "fresh";
}

export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const RANK = { complete: 2, partial: 1, none: 0 } as const;

/**
 * One signal per key, in a fixed order. A complete reading replaces a partial one. Two complete
 * readings that differ are a conflict without a value. When the provider sampled, repeated
 * queries differ by nature, so the latest stays and is marked partial.
 */
export function reconcile(input: readonly Signal[]): Signal[] {
  const groups = new Map<string, Signal[]>();
  for (const signal of input) {
    parseSignal(signal);
    const key = signalKey(signal);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [signal]);
    else group.push(signal);
  }
  const signals = [...groups.values()].map((group): Signal => {
    if (group.length > 1) {
      group.sort(
        (a, b) =>
          RANK[b.coverage.state] - RANK[a.coverage.state] ||
          compareText(b.observedAt, a.observedAt) ||
          compareText(signalDigest(a), signalDigest(b)),
      );
    }
    const latest = group[0] as Signal;
    const complete = group.filter((s) => s.coverage.state === "complete");
    if (group.some((s) => s.coverage.reason === "conflict")) {
      return { ...latest, value: null, coverage: { state: "none", reason: "conflict" } };
    }
    if (new Set(complete.map((s) => s.value)).size <= 1) return latest;
    const sampled = complete.some((s) => s.sampling.interval === null || s.sampling.interval > 1);
    return sampled
      ? { ...latest, coverage: { state: "partial", reason: "sampled_variation" } }
      : { ...latest, value: null, coverage: { state: "none", reason: "conflict" } };
  });
  return signals.sort(
    (a, b) => compareText(a.windowStart, b.windowStart) || compareText(signalKey(a), signalKey(b)),
  );
}

export interface Total {
  readonly value: number | null;
  readonly coverage: SignalCoverage;
}

/** Adds one metric of one scope over a window. A hole makes the total partial, never smaller. */
export function total(signals: readonly Signal[], kind: MetricKind, window: Window): Total {
  if (METRICS[kind].combine !== "sum") throw new TypeError("this metric does not add up over time");
  const parts = signals
    .filter((s) => s.kind === kind)
    .sort((a, b) => compareText(a.windowStart, b.windowStart));
  const scopes = parts.map((s) => [s.project, s.environment, s.scopeAlias, s.origin].join("|"));
  if (new Set(scopes).size > 1) throw new TypeError("different scopes or origins do not add up");
  let at = toMs(window.start);
  let value: number | null = null;
  let reason: GapReason | null = null;
  for (const part of parts) {
    const start = toMs(part.windowStart);
    if (start < at || toMs(part.windowEnd) > toMs(window.end)) {
      throw new TypeError("the parts overlap or leave the window");
    }
    if (start > at) reason ??= "no_rows";
    reason ??= part.coverage.reason;
    if (part.value !== null) value = (value ?? 0) + part.value;
    at = toMs(part.windowEnd);
  }
  if (at < toMs(window.end)) reason ??= "no_rows";
  if (value === null) return { value, coverage: { state: "none", reason: reason ?? "no_rows" } };
  return { value, coverage: { state: reason === null ? "complete" : "partial", reason } };
}
