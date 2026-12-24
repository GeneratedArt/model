import { canonicalize } from "@generatedart/contracts";
import type { ResourceRef } from "../../core/contracts/index.ts";
import {
  MINUTE,
  responseSchema,
  splitWindow,
  toMs,
  windowOf,
  type GapReason,
  type Reader,
  type Source,
  type Window,
} from "../contracts/index.ts";
import {
  dataset,
  GRANULARITY,
  queryId,
  requiredFields,
  settingsId,
  type DatasetName,
  type Granularity,
} from "./queries.ts";

/** Data younger than this may still change. The docs give no figure, so this is our margin. */
export const SETTLING_MS = 5 * MINUTE;
/** Rows asked for at once, whatever the plan would allow. */
const MAX_ROWS = 1000;

export interface Row {
  readonly count?: number;
  readonly sum?: { readonly requests: number; readonly errors: number };
  readonly quantiles?: { readonly cpuTimeP50: number; readonly cpuTimeP99: number };
  readonly avg?: {
    readonly lagTime?: number;
    readonly messages?: number;
    readonly concurrency?: number;
    readonly sampleInterval?: number;
  };
  readonly dimensions: {
    readonly bucket: string;
    readonly scriptName?: string;
    readonly queueId?: string;
    readonly actionType?: string;
    readonly outcome?: string;
  };
}

export interface Bucket {
  readonly window: Window;
  /** Null when nothing was measured. An empty list never occurs. */
  readonly rows: readonly Row[] | null;
  readonly gap: GapReason | null;
  readonly source: Source;
}

const amount = { type: "number", minimum: 0 } as const;
const whole = { type: "integer", minimum: 0 } as const;
const name = { type: "string", maxLength: 256 } as const;
const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const scopes = (inner: object) =>
  object({
    viewer: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: {
        accounts: { type: "array", minItems: 1, maxItems: 1, items: inner },
        zones: { type: "array", minItems: 1, maxItems: 1, items: inner },
      },
    },
  });

interface Scoped<T> {
  readonly viewer: { readonly accounts?: readonly T[]; readonly zones?: readonly T[] };
}
const rowsCheck = responseSchema<Scoped<{ rows: Row[] }>>(
  scopes(
    object({
      rows: {
        type: "array",
        maxItems: MAX_ROWS,
        items: object(
          {
            count: whole,
            sum: object({ requests: whole, errors: whole }),
            quantiles: object({ cpuTimeP50: amount, cpuTimeP99: amount }),
            avg: object(
              {
                ...{ lagTime: amount, messages: amount, concurrency: amount },
                sampleInterval: { type: "number", minimum: 1 },
              },
              [],
            ),
            dimensions: object(
              {
                bucket: { type: "string", pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:00Z$" },
                ...{ scriptName: name, queueId: name, actionType: name, outcome: name },
              },
              ["bucket"],
            ),
          },
          ["dimensions"],
        ),
      },
    }),
  ),
);

interface Settings {
  readonly enabled: boolean;
  readonly availableFields: readonly string[];
  readonly maxDuration: number;
  readonly maxPageSize: number;
  readonly notOlderThan: number;
}
const settingsCheck = responseSchema<Scoped<{ settings: { dataset: Settings } }>>(
  scopes(
    object({
      settings: object({
        dataset: object({
          enabled: { type: "boolean" },
          availableFields: { type: "array", maxItems: 2000, items: name },
          ...{ maxDuration: whole, maxPageSize: whole, notOlderThan: whole },
        }),
      }),
    }),
  ),
);

function only<T>({ viewer }: Scoped<T>): T {
  return [...(viewer.accounts ?? []), ...(viewer.zones ?? [])][0] as T;
}

/** Selections of this dataset that a row lacks mean that the answer is not what was asked. */
const isComplete = (row: Row, fields: readonly string[]): boolean =>
  fields.every((field) => {
    const [group = "", key] = field.split("_");
    const value = (row as unknown as Record<string, object | undefined>)[group];
    return value !== undefined && (key === undefined || Object.hasOwn(value, key));
  });

const groupKey = ({ dimensions: { actionType, outcome } }: Row) =>
  JSON.stringify([actionType, outcome]);

/**
 * Reads one dataset for one target. First it asks what the caller may see of it, then it reads
 * the window in as few parts as the limits allow. Every bucket of the window is in the result,
 * and one without data says why.
 */
export async function readDataset(
  reader: Reader,
  datasetName: DatasetName,
  target: { readonly ref: ResourceRef; readonly ids: Readonly<Record<string, string>> },
  window: Window,
  granularity: Granularity,
): Promise<Bucket[]> {
  const spec = dataset(datasetName);
  const step = GRANULARITY[granularity];
  const scopeVariables =
    spec.scope === "account"
      ? { accountTag: target.ids["account_id"] ?? "" }
      : { zoneTag: target.ids["zone_id"] ?? "" };
  const buckets = new Map<number, Bucket>();
  const fill = (part: Window, gap: GapReason, source: Source) => {
    for (const one of splitWindow(part, step)) {
      buckets.set(toMs(one.start), { window: one, rows: null, gap, source });
    }
  };
  const result = () => [...buckets.values()];

  const settings = await reader.read(
    { operationId: settingsId(datasetName), target: target.ref, params: scopeVariables },
    (data) => only(settingsCheck(data)).settings.dataset,
  );
  if (settings.gap !== null) {
    fill(window, settings.gap, settings.source);
    return result();
  }
  const { enabled, availableFields, maxDuration, maxPageSize, notOlderThan } = settings.data;
  const available = new Set(availableFields);
  const fields = requiredFields(datasetName, granularity);
  const limit = Math.min(maxPageSize, MAX_ROWS);
  const perPart = Math.min(
    Math.floor((maxDuration * 1000) / step),
    Math.floor(limit / spec.rowsPerBucket),
  );
  const blocked: GapReason | null = !enabled
    ? "not_entitled"
    : !fields.every((field) => available.has(field))
      ? "schema_drift"
      : perPart < 1
        ? "unsupported"
        : null;
  if (blocked !== null) {
    fill(window, blocked, settings.source);
    return result();
  }
  const [start, end] = [toMs(window.start), toMs(window.end)];
  const oldest = Math.ceil((reader.now - notOlderThan * 1000) / step) * step;
  const from = Math.min(Math.max(start, oldest), end);
  if (from > start) fill(windowOf(start, from), "retention", settings.source);

  let stopped: { gap: GapReason; source: Source } | null = null;
  for (const part of from < end ? splitWindow(windowOf(from, end), perPart * step) : []) {
    // After a refusal or an exhausted budget, more of the same helps nobody.
    if (stopped !== null) {
      fill(part, stopped.gap, stopped.source);
      continue;
    }
    const answer = await reader.read(
      {
        operationId: queryId(datasetName, granularity),
        target: target.ref,
        params: {
          ...scopeVariables,
          ...(spec.target === null
            ? {}
            : { [spec.target.variable]: target.ids[spec.target.id] ?? "" }),
          ...{ start: part.start, end: part.end, limit },
        },
      },
      (data) => only(rowsCheck(data)).rows,
    );
    fill(part, answer.gap ?? "no_rows", answer.source);
    if (answer.gap !== null) {
      stopped = { gap: answer.gap, source: answer.source };
      continue;
    }
    const expected = fields.filter((f) => !f.startsWith("dimensions_datetime"));
    const seen = new Map<number, Map<string, Row>>();
    const bad = new Map<number, GapReason>();
    let foreign = false;
    for (const row of answer.data) {
      const at = Date.parse(row.dimensions.bucket);
      const known = buckets.get(at);
      const echo = spec.echo as "scriptName" | "queueId" | null;
      const mine = echo === null || row.dimensions[echo] === target.ids[spec.target?.id ?? ""];
      if (!mine) {
        foreign = true;
      } else if (known === undefined || at < toMs(part.start) || at >= toMs(part.end)) {
        // A time nobody asked about: the filter did not do what the query says.
        foreign = true;
      } else if (!isComplete(row, expected)) {
        bad.set(at, "malformed");
      } else {
        const rows = seen.get(at) ?? new Map<string, Row>();
        const earlier = rows.get(groupKey(row));
        // The same row twice is one row. Two different ones cannot both be right.
        if (earlier !== undefined && canonicalize(earlier) !== canonicalize(row)) {
          bad.set(at, "conflict");
        }
        rows.set(groupKey(row), row);
        seen.set(at, rows);
      }
    }
    if (foreign) {
      // The filter was not applied, so the other rows cannot be trusted either.
      fill(part, "scope_mismatch", answer.source);
      continue;
    }
    const full = answer.data.length >= limit;
    for (const [at, rows] of seen) {
      const one = windowOf(at, at + step);
      const gap = bad.get(at) ?? null;
      buckets.set(at, {
        window: one,
        rows: gap === null ? [...rows.values()] : null,
        gap: gap ?? (full ? "truncated" : at + step > reader.now - SETTLING_MS ? "settling" : null),
        source: answer.source,
      });
    }
    for (const [at, gap] of bad) {
      if (!seen.has(at)) {
        buckets.set(at, {
          window: windowOf(at, at + step),
          rows: null,
          gap,
          source: answer.source,
        });
      }
    }
    if (full) {
      for (const one of splitWindow(part, step)) {
        const at = toMs(one.start);
        if (!seen.has(at) && !bad.has(at)) {
          buckets.set(at, { window: one, rows: null, gap: "truncated", source: answer.source });
        }
      }
    }
  }
  return result().sort((a, b) => toMs(a.window.start) - toMs(b.window.start));
}
