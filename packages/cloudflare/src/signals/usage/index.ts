import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  outcomeSchema,
  type Context,
  type Outcome,
  type Schema,
} from "../../core/contracts/index.ts";
import {
  compareText,
  DAY,
  isMeasured,
  listOf,
  parseWindow,
  pick,
  responseSchema,
  runTool,
  SIGNAL_SCHEMA,
  signalGaps,
  splitWindow,
  toIso,
  toMs,
  toSignal,
  WINDOW_SCHEMA,
  type GapReason,
  type Reader,
  type Signal,
  type SignalPorts,
  type Window,
} from "../contracts/index.ts";
import type { QueryBudget } from "./budget.ts";

export * from "./budget.ts";

export interface UsagePorts extends SignalPorts {
  readonly budget: QueryBudget;
  /**
   * Whether everything in this account belongs to the caller's project, decided by the host.
   * When it does not, only usage of granted zones is reported and no cost at all.
   */
  ownsAccount(context: Context, scopeAlias: string): boolean;
}

/**
 * Quantities and rated cost come from one operation of the shared manifest. It is a POST, because
 * the filter is in the body, and it only reads.
 */
const USAGE_OPERATION = "billing.usage.query";
/** The provider allows 31 days in one request. */
const MAX_DAYS = 31;
const MAX_ROWS = 5000;
/** With the longest names these stay below 256 KiB. */
const MAX_LINES = 750;
/** A day that ended less than this ago may still grow. Our margin, not a provider figure. */
export const USAGE_SETTLING_MS = DAY;
const NANO = 1e9;

const text = { type: "string", minLength: 1, maxLength: 200 } as const;
const numberOrNull = { type: ["number", "null"] } as const;
// Neither may be something that looks like a provider ID.
const METRIC_KEY = {
  type: "string",
  pattern:
    "^(?!.*[0-9a-fA-F]{32})(?!.*[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-)[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$",
} as const;
const UNIT = /^[A-Za-z]{1,20}(?:[ /-][A-Za-z]{1,20}){0,4}$/;
const UNKNOWN_UNIT = "unrecognized";
const day = { type: "string", pattern: "^\\d{4}-\\d\\d-\\d\\dT00:00:00(\\.0+)?Z$" } as const;

const object = (
  properties: Record<string, object>,
  required = Object.keys(properties),
): Schema => ({
  ...{ type: "object", additionalProperties: false, required, properties },
});

interface RawRow {
  readonly ChargePeriodStart: string;
  readonly ChargePeriodEnd: string;
  readonly x_BillableMetricId: string;
  readonly ConsumedUnit: string;
  readonly ConsumedQuantity?: number | null;
  readonly BilledCost?: number | null;
  readonly BillingCurrency?: string | null;
  readonly ChargeClass?: "Correction" | null;
  readonly x_ZoneId?: string | null;
}
const REQUIRED = [
  ...(["ChargePeriodStart", "ChargePeriodEnd", "x_BillableMetricId", "ConsumedUnit"] as const),
];
const ROW_PROPERTIES = {
  ...{ ChargePeriodStart: day, ChargePeriodEnd: day },
  ...{ x_BillableMetricId: METRIC_KEY, ConsumedUnit: text },
  ...{ ConsumedQuantity: numberOrNull, BilledCost: numberOrNull },
  BillingCurrency: { type: ["string", "null"], pattern: "^[A-Z]{3}$" },
  ChargeClass: { enum: ["Correction", null] },
  x_ZoneId: { type: ["string", "null"], maxLength: 64 },
};
const checkRow = responseSchema<RawRow>(object(ROW_PROPERTIES, REQUIRED));

/** Names and account numbers in a row are not picked, so they go no further. */
const decodeRows =
  (window: Window) =>
  (data: unknown): RawRow[] =>
    listOf(data, MAX_ROWS).map((value) => {
      const row = checkRow(pick(value, Object.keys(ROW_PROPERTIES)));
      const [start, end] = [toMs(row.ChargePeriodStart), toMs(row.ChargePeriodEnd)];
      if (end - start !== DAY || start < toMs(window.start) || end > toMs(window.end)) {
        throw new ConnectorError("malformed_response", "a charge period is outside the window");
      }
      return row;
    });

const body = (window: Window, metric: "usage" | "cost", more: object) => ({
  Metric: metric,
  TimePeriod: { From: window.start, To: window.end },
  ...more,
});

function usageWindow(reader: Reader, value: unknown): Window {
  const window = parseWindow(value, { maxMs: MAX_DAYS * DAY, alignMs: DAY });
  if (toMs(window.end) > reader.now + DAY) {
    throw new ConnectorError("invalid_request", "/window: ends in the future");
  }
  return window;
}

/** Days of the window that may still change. */
const openDays = (reader: Reader, window: Window): Set<string> =>
  new Set(
    splitWindow(window, DAY)
      .filter(({ end }) => toMs(end) > reader.now - USAGE_SETTLING_MS)
      .map(({ start }) => start),
  );

export interface UsageLine {
  readonly metric: string;
  readonly day: string;
  /** Null when the provider sent none. Zero means measured and unused. */
  readonly quantity: number | null;
  readonly unit: string;
  /** Alias of the zone, or of an account that belongs to this project alone. */
  readonly attributedTo: string;
}
export interface UsageReport {
  readonly lines: readonly UsageLine[];
  /**
   * Whether the account has usage that cannot be attributed to this project. How much, and of
   * what, is not disclosed.
   */
  readonly hasUnassigned: boolean;
  /** Metrics that were asked for and not reported. Not the same as zero. */
  readonly notReported: readonly string[];
}

const KEYS_SCHEMA = { type: "array", items: METRIC_KEY, maxItems: 50, uniqueItems: true } as const;
export const USAGE_QUERY_SCHEMA = object({
  scopeAlias: ALIAS_SCHEMA,
  window: WINDOW_SCHEMA,
  metricKeys: { ...KEYS_SCHEMA, minItems: 1 },
});
const checkUsage = compileSchema<{
  scopeAlias: string;
  window: Window;
  metricKeys: readonly string[];
}>(USAGE_QUERY_SCHEMA);
export const USAGE_REPORT_SCHEMA = object({
  lines: {
    type: "array",
    maxItems: MAX_LINES,
    items: object({
      ...{ metric: METRIC_KEY, day: { type: "string" }, quantity: numberOrNull, unit: text },
      attributedTo: ALIAS_SCHEMA,
    }),
  },
  hasUnassigned: { type: "boolean" },
  notReported: KEYS_SCHEMA,
});
export const USAGE_REPORT_OUTCOME_SCHEMA = outcomeSchema(USAGE_REPORT_SCHEMA);

const account = (reader: Reader, scopeAlias: string) =>
  reader.resolve({ kind: "account", alias: scopeAlias, scopeAlias });

/** Metered quantities per day. It says what was used and not what it cost. */
export const inspectUsage = (
  ports: UsagePorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<UsageReport>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.inspect_usage", maxCalls: 1, check: checkUsage },
    args,
    async (reader, { scopeAlias, window: asked, metricKeys }) => {
      const window = usageWindow(reader, asked);
      const target = account(reader, scopeAlias);
      const owned = ports.ownsAccount(reader.context, scopeAlias);
      ports.budget.take(reader.context.projectKey, reader.now);
      const answer = await reader.read(
        {
          operationId: USAGE_OPERATION,
          target: target.ref,
          params: body(window, "usage", {
            Granularity: "DAILY",
            ...(owned ? {} : { GroupBy: [{ Type: "DIMENSION", Key: "zone_id" }] }),
          }),
        },
        decodeRows(window),
      );
      if (answer.gap !== null) return reader.failFirst();
      const open = openDays(reader, window);
      const gaps = new Set<string>();
      const lines = new Map<string, UsageLine>();
      let hasUnassigned = false;
      for (const row of answer.data) {
        const attributedTo = owned
          ? scopeAlias
          : typeof row.x_ZoneId === "string"
            ? reader.aliasOf("zone", scopeAlias, row.x_ZoneId)
            : null;
        if (attributedTo === null) {
          hasUnassigned = true;
          continue;
        }
        const metric = row.x_BillableMetricId;
        if (!metricKeys.includes(metric)) continue;
        const at = toIso(toMs(row.ChargePeriodStart));
        const isUnit = UNIT.test(row.ConsumedUnit);
        const unit = isUnit ? row.ConsumedUnit : UNKNOWN_UNIT;
        // A number means nothing without its unit.
        const quantity = isUnit ? (row.ConsumedQuantity ?? null) : null;
        if (!isUnit) gaps.add(`${metric}: malformed`);
        const key = [metric, at, attributedTo, unit].join("|");
        const earlier = lines.get(key);
        if (quantity === null) gaps.add(`${metric}: no_rows`);
        if (open.has(at)) gaps.add(`${metric}: settling`);
        lines.set(key, {
          ...{ metric, day: at, unit, attributedTo },
          // Rows of one day add up. An unknown part makes the sum unknown.
          quantity:
            earlier === undefined
              ? quantity
              : earlier.quantity === null || quantity === null
                ? null
                : earlier.quantity + quantity,
        });
      }
      if (hasUnassigned) gaps.add("shared usage: not attributed");
      const reported = new Set([...lines.values()].map(({ metric }) => metric));
      const notReported = metricKeys.filter((key) => !reported.has(key));
      for (const metric of reported) {
        const own = [...lines.values()].filter((l) => l.metric === metric);
        // Per owner, or one zone would hide the missing days of another.
        for (const owner of new Set(own.map((l) => l.attributedTo))) {
          const days = new Set(own.filter((l) => l.attributedTo === owner).map((l) => l.day));
          if (days.size < splitWindow(window, DAY).length) {
            gaps.add(`${metric}: days without a row`);
          }
        }
      }
      for (const key of notReported) gaps.add(`${key}: no_rows`);
      if (lines.size > MAX_LINES) {
        throw new ConnectorError("response_too_large", "too many lines, ask for fewer metrics");
      }
      const sorted = [...lines].sort(([a], [b]) => compareText(a, b)).map(([, line]) => line);
      return reader.finish(
        { lines: sorted, hasUnassigned, notReported },
        { gaps: [...gaps], items: sorted.length, measured: true },
      );
    },
  );

export interface CostLine {
  readonly metric: string;
  readonly day: string;
  /** Billionths of the currency. Null when the provider sent no price. */
  readonly amountNano: number | null;
  readonly currency: string | null;
  /** Corrects an earlier charge. It can be negative. */
  readonly correction: boolean;
}
export interface CostReport {
  /** Rated usage. An invoice can differ by credits, taxes, commitments and later corrections. */
  readonly basis: "rated_usage";
  readonly isInvoice: false;
  readonly lines: readonly CostLine[];
  /** One total per currency. Currencies are never converted or added. */
  readonly totals: readonly { currency: string; amountNano: number }[];
  /** Lines without a price. They are not in any total. */
  readonly unpriced: number;
  /** US dollars per day. */
  readonly signals: readonly Signal[];
}

export const COST_QUERY_SCHEMA = object({ scopeAlias: ALIAS_SCHEMA, window: WINDOW_SCHEMA });
const checkCost = compileSchema<{ scopeAlias: string; window: Window }>(COST_QUERY_SCHEMA);
const nano = { type: "integer" } as const;
export const COST_REPORT_SCHEMA = object({
  basis: { const: "rated_usage" },
  isInvoice: { const: false },
  lines: {
    type: "array",
    maxItems: MAX_LINES,
    items: object({
      metric: METRIC_KEY,
      day: { type: "string" },
      amountNano: { type: ["integer", "null"] },
      currency: { type: ["string", "null"] },
      correction: { type: "boolean" },
    }),
  },
  totals: {
    type: "array",
    maxItems: 20,
    items: object({ currency: { type: "string" }, amountNano: nano }),
  },
  unpriced: { type: "integer", minimum: 0 },
  signals: { type: "array", items: SIGNAL_SCHEMA, maxItems: MAX_DAYS },
});
export const COST_REPORT_OUTCOME_SCHEMA = outcomeSchema(COST_REPORT_SCHEMA);

const toNano = (amount: number): number => {
  const nano = Math.round(amount * NANO);
  if (!Number.isSafeInteger(nano)) {
    throw new ConnectorError("malformed_response", "an amount is out of range");
  }
  return nano === 0 ? 0 : nano;
};

/** Rated cost of an account that belongs to one project. It changes nothing and pays nothing. */
export const inspectBilling = (
  ports: UsagePorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<CostReport>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.inspect_billing", maxCalls: 1, check: checkCost },
    args,
    async (reader, { scopeAlias, window: asked }) => {
      const window = usageWindow(reader, asked);
      const target = account(reader, scopeAlias);
      if (!ports.ownsAccount(reader.context, scopeAlias)) {
        // The provider cannot split cost by zone, so any figure would include other projects.
        throw new ConnectorError("policy_denied", "cost of a shared account is not attributed");
      }
      ports.budget.take(reader.context.projectKey, reader.now);
      const answer = await reader.read(
        {
          operationId: USAGE_OPERATION,
          target: target.ref,
          // With a granularity the provider adds up only US dollars and drops the rest.
          params: body(window, "cost", {}),
        },
        decodeRows(window),
      );
      if (answer.gap !== null) return reader.failFirst();
      const lines = new Map<string, CostLine>();
      for (const row of answer.data) {
        const { BilledCost: cost = null, BillingCurrency: currency = null } = row;
        const priced = cost !== null && currency !== null;
        const line: CostLine = {
          metric: row.x_BillableMetricId,
          day: toIso(toMs(row.ChargePeriodStart)),
          amountNano: priced ? toNano(cost) : null,
          currency: priced ? currency : null,
          correction: row.ChargeClass === "Correction",
        };
        const key = [line.day, line.metric, line.currency ?? "", line.correction].join("|");
        const earlier = lines.get(key)?.amountNano ?? 0;
        lines.set(key, {
          ...line,
          amountNano: line.amountNano === null ? null : line.amountNano + earlier,
        });
      }
      if (lines.size > MAX_LINES) {
        throw new ConnectorError("response_too_large", "too many lines, ask for a shorter window");
      }
      const sorted = [...lines].sort(([a], [b]) => compareText(a, b)).map(([, line]) => line);
      const totals = new Map<string, number>();
      for (const { currency, amountNano } of sorted) {
        if (currency !== null && amountNano !== null) {
          totals.set(currency, (totals.get(currency) ?? 0) + amountNano);
        }
      }
      const open = openDays(reader, window);
      const signals = splitWindow(window, DAY).map((one) => {
        const ofDay = sorted.filter((line) => line.day === one.start);
        const dollars = ofDay.filter((line) => line.currency === "USD");
        const gap: GapReason | null =
          dollars.length < ofDay.length ? "unpriced" : open.has(one.start) ? "settling" : null;
        return toSignal(
          reader.context,
          "cost.metered",
          scopeAlias,
          one,
          {
            value:
              dollars.length === 0
                ? null
                : dollars.reduce((sum, line) => sum + (line.amountNano ?? 0), 0),
            gap: ofDay.length === 0 ? "no_rows" : gap,
            sampling: { method: "none", interval: 1 },
          },
          answer.source,
        );
      });
      return reader.finish<CostReport>(
        {
          ...{ basis: "rated_usage", isInvoice: false, lines: sorted },
          totals: [...totals]
            .sort(([a], [b]) => compareText(a, b))
            .map(([currency, amountNano]) => ({ currency, amountNano })),
          unpriced: sorted.filter(({ amountNano }) => amountNano === null).length,
          signals,
        },
        {
          gaps: signalGaps(signals),
          items: sorted.length,
          measured: sorted.length > 0 || isMeasured(signals),
        },
      );
    },
  );
