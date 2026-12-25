import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  outcomeSchema,
  type CursorSealer,
  type Outcome,
  type Schema,
} from "../../core/contracts/index.ts";
import {
  CHANGE_SCHEMA,
  DAY,
  listOf,
  MINUTE,
  parseChange,
  parseWindow,
  pick,
  responseSchema,
  runTool,
  SETTLING_MS,
  SIGNAL_SCHEMA,
  signalGaps,
  splitWindow,
  toIso,
  toMs,
  toSignal,
  WINDOW_SCHEMA,
  type Change,
  type GapReason,
  type MetricKind,
  type Reader,
  type Signal,
  type SignalPorts,
  type Source,
  type Window,
} from "../contracts/index.ts";
import { categorize, FAILURE_CATEGORIES, LOG_CATEGORIES, type LogCategory } from "./catalog.ts";

export { categorize, LOG_CATEGORIES, type LogCategory } from "./catalog.ts";
export { LOG_OPERATIONS, SECURITY_ENTRIES, SECURITY_QUERIES } from "./operations.ts";

export interface LogPorts extends SignalPorts {
  readonly cursors: CursorSealer;
}

/** Workers Logs keeps seven days at most, three on the free plan. */
export const LOG_RETENTION_MS = 7 * DAY;
const LEVELS = ["debug", "info", "log", "warn", "error", "unknown"] as const;
type Level = (typeof LEVELS)[number];
const OUTCOMES = [
  ...["ok", "exception", "exceededCpu", "exceededMemory", "exceededWallTime", "canceled"],
  ...["responseStreamDisconnected", "scriptNotFound", "unknown"],
] as const;
const MAX_PAGE = 200;

/** One log event, reduced to approved fields. */
export interface LogRecord {
  readonly at: string;
  readonly level: Level;
  readonly category: LogCategory;
  readonly outcome: string;
  readonly statusCode: number | null;
  /** Alias of the deployed version. Null when unknown or not granted. */
  readonly versionAlias: string | null;
  readonly truncated: boolean;
}
export interface LogPage {
  readonly records: readonly LogRecord[];
  /** Events left out because they were not this Worker's or were outside the window. */
  readonly withheld: number;
  readonly signals: readonly Signal[];
}

export interface LogQuery {
  readonly resourceAlias: string;
  readonly scopeAlias: string;
  readonly window: Window;
  readonly level: Level | null;
  readonly limit: number;
  readonly cursor: string | null;
}

const LOG_QUERY_PROPERTIES = {
  resourceAlias: ALIAS_SCHEMA,
  scopeAlias: ALIAS_SCHEMA,
  window: WINDOW_SCHEMA,
  level: { enum: [...LEVELS.slice(0, -1), null] },
};
export const LOG_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["resourceAlias", "scopeAlias", "window", "level", "limit", "cursor"],
  properties: {
    ...LOG_QUERY_PROPERTIES,
    limit: { type: "integer", minimum: 1, maximum: MAX_PAGE },
    cursor: { type: ["string", "null"], maxLength: 8192 },
  },
} satisfies Schema;
export const LOG_PAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["records", "withheld", "signals"],
  properties: {
    records: {
      type: "array",
      maxItems: MAX_PAGE,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          ...["at", "level", "category", "outcome", "statusCode", "versionAlias", "truncated"],
        ],
        properties: {
          at: { type: "string" },
          level: { enum: [...LEVELS] },
          category: { enum: [...LOG_CATEGORIES] },
          outcome: { enum: [...OUTCOMES] },
          statusCode: { type: ["integer", "null"], minimum: 100, maximum: 599 },
          versionAlias: { anyOf: [ALIAS_SCHEMA, { type: "null" }] },
          truncated: { type: "boolean" },
        },
      },
    },
    withheld: { type: "integer", minimum: 0 },
    signals: { type: "array", items: SIGNAL_SCHEMA, maxItems: 10 },
  },
} satisfies Schema;
export const LOG_PAGE_OUTCOME_SCHEMA = outcomeSchema(LOG_PAGE_SCHEMA);
const checkLogQuery = compileSchema<LogQuery>(LOG_QUERY_SCHEMA);

interface RawEvent {
  readonly timestamp: number;
  readonly metadata: Record<string, unknown>;
  readonly worker: Record<string, unknown>;
  readonly text: unknown;
  readonly cut: boolean;
}
const checkEvent = responseSchema<{ timestamp: number }>({
  type: "object",
  additionalProperties: false,
  required: ["timestamp"],
  properties: { timestamp: { type: "integer", minimum: 0, maximum: 8_640_000_000_000_000 } },
});

const orEmpty = (value: unknown, keys: readonly string[]) =>
  value === undefined || value === null ? {} : pick(value, keys);

function decodeEvent(value: unknown): RawEvent {
  const event = pick(value, ["timestamp", "$metadata", "$workers"]);
  const { timestamp } = checkEvent(pick(event, ["timestamp"]));
  const metadata = orEmpty(event["$metadata"], [
    ...["id", "level", "message", "error", "service", "statusCode"],
  ]);
  const worker = orEmpty(event["$workers"], [
    ...["scriptName", "scriptVersion", "outcome", "truncated"],
  ]);
  // The error text says more than the message when there are both.
  const text = metadata["error"] ?? metadata["message"];
  return { timestamp, metadata, worker, text, cut: worker["truncated"] === true };
}

const decodeEvents = (data: unknown, limit: number): RawEvent[] => {
  const { events } = pick(data, ["events"]);
  const { events: rows } = pick(events, ["events"]);
  return listOf(rows, limit).map(decodeEvent);
};

const known = <T>(list: readonly T[], value: unknown, otherwise: T): T =>
  list.includes(value as T) ? (value as T) : otherwise;

const LOG_SIGNALS = {
  "log.events": () => true,
  "log.errors": (r) => r.level === "error",
  "log.render_timeout": (r) => r.category === "render_timeout",
  "log.storage_write_failed": (r) => r.category === "storage_write_failed",
} as const satisfies Partial<Record<MetricKind, (record: LogRecord) => boolean>>;

/**
 * The counts of one page again, minute by minute, so that a line counts for the time it was
 * written. A page without lines stays as it is.
 */
export function perMinute({ records, signals }: LogPage): Signal[] {
  return signals.flatMap((signal): Signal[] => {
    const settled = toMs(signal.observedAt) - SETTLING_MS;
    const keep = LOG_SIGNALS[signal.kind as keyof typeof LOG_SIGNALS];
    if (signal.value === null) return [signal];
    const counts = new Map<number, number>();
    for (const record of records.filter(keep)) {
      const minute = Math.floor(toMs(record.at) / MINUTE);
      counts.set(minute, (counts.get(minute) ?? 0) + 1);
    }
    return splitWindow({ start: signal.windowStart, end: signal.windowEnd }, MINUTE).map((one) => ({
      ...signal,
      ...{ windowStart: one.start, windowEnd: one.end },
      value: counts.get(Math.floor(toMs(one.start) / MINUTE)) ?? 0,
      coverage:
        signal.coverage.reason === "settling" && toMs(one.end) <= settled
          ? { state: "complete", reason: null }
          : signal.coverage,
    }));
  });
}

const logTool = (
  ports: LogPorts,
  context: unknown,
  operationId: string,
  check: (args: unknown) => LogQuery,
  args: unknown,
): Promise<Outcome<LogPage>> =>
  runTool(ports, context, { operationId, maxCalls: 1, check }, args, async (reader, query) => {
    const window = parseWindow(query.window, { maxMs: DAY });
    const { resourceAlias: alias, scopeAlias, level, limit, cursor } = query;
    const { ref, ids, grantRevision } = reader.resolve({ kind: "worker", alias, scopeAlias });
    const script = ids["script_name"];
    if (script === undefined) throw new ConnectorError("policy_denied", "alias is not a Worker");
    const binding = {
      context: reader.context,
      operationId,
      query: { ref, window, level, limit },
      revision: grantRevision,
    };
    const offset = cursor === null ? null : ports.cursors.open(binding, cursor, reader.now);
    const from = Math.max(toMs(window.start), reader.now - LOG_RETENTION_MS);
    const summarize = (records: readonly LogRecord[] | null, gap: GapReason | null, at: Source) =>
      (Object.keys(LOG_SIGNALS) as (keyof typeof LOG_SIGNALS)[]).map((kind) =>
        toSignal(
          reader.context,
          kind,
          alias,
          window,
          {
            value: records === null ? null : records.filter(LOG_SIGNALS[kind]).length,
            gap,
            sampling: { method: "head", interval: null },
          },
          at,
        ),
      );
    if (from >= toMs(window.end)) {
      const signals = summarize(null, "retention", reader.local());
      const empty: LogPage = { records: [], withheld: 0, signals };
      return reader.finish(empty, { gaps: signalGaps(signals), items: 0, measured: false });
    }
    const filters = [
      // The transport adds the filter for the Worker, and `dry`, so that nothing is kept.
      ...(level === null
        ? []
        : [
            {
              ...{ kind: "filter", key: "$metadata.level", operation: "eq" },
              ...{ type: "string", value: level },
            },
          ]),
    ];
    const answer = await reader.read(
      {
        operationId: "telemetry.events.query",
        target: ref,
        params: {
          queryId: "generatedart-signals",
          view: "events",
          limit,
          timeframe: { from, to: toMs(window.end) },
          parameters: { filterCombination: "and", filters },
          ...(offset === null ? {} : { offset, offsetDirection: "next" }),
        },
      },
      (data) => decodeEvents(data, limit),
    );
    if (answer.gap !== null) {
      const signals = summarize(null, answer.gap, answer.source);
      const empty: LogPage = { records: [], withheld: 0, signals };
      return reader.finish(empty, { gaps: signalGaps(signals), items: 0, measured: false });
    }
    const own = answer.data.filter(
      ({ timestamp, metadata, worker }) =>
        (worker["scriptName"] ?? metadata["service"]) === script &&
        timestamp >= from &&
        timestamp < toMs(window.end),
    );
    const records = own.map(({ timestamp, metadata, worker, text, cut }): LogRecord => {
      const version = orEmpty(worker["scriptVersion"], ["id"])["id"];
      const status = metadata["statusCode"];
      return {
        at: toIso(timestamp),
        level: known(LEVELS, metadata["level"], "unknown"),
        category: categorize(text),
        outcome: known(OUTCOMES, worker["outcome"], "unknown"),
        statusCode:
          Number.isInteger(status) && Number(status) >= 100 && Number(status) <= 599
            ? Number(status)
            : null,
        versionAlias:
          typeof version === "string"
            ? reader.aliasOf("worker_version", scopeAlias, version)
            : null,
        truncated: cut,
      };
    });
    const last = answer.data.at(-1)?.metadata["id"];
    const more = answer.data.length === limit && typeof last === "string";
    const withheld = answer.data.length - own.length;
    // One page is not the window. Neither is a search for one level or a list with holes.
    const gap: GapReason | null =
      withheld > 0
        ? "scope_mismatch"
        : answer.data.length === limit || offset !== null || level !== null
          ? "truncated"
          : from > toMs(window.start)
            ? "retention"
            : toMs(window.end) > reader.now - SETTLING_MS
              ? "settling"
              : null;
    // No events can also mean that logging is off, so it is a gap and not a zero.
    const signals = summarize(records.length === 0 ? null : records, gap, answer.source);
    return reader.finish<LogPage>(
      { records, withheld, signals },
      {
        gaps: signalGaps(signals),
        items: records.length,
        measured: true,
        cursor: more ? ports.cursors.seal(binding, last, reader.now) : null,
      },
    );
  });

/** Events of one Worker, page by page. */
export const queryLogs = (
  ports: LogPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<LogPage>> => logTool(ports, context, "signals.query_logs", checkLogQuery, args);

export const WORKER_LOGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["resourceAlias", "scopeAlias", "window", "level"],
  properties: LOG_QUERY_PROPERTIES,
} satisfies Schema;
const checkWorkerLogs = compileSchema<Omit<LogQuery, "limit" | "cursor">>(WORKER_LOGS_SCHEMA);

/** The newest events of one Worker, without paging. */
export const getWorkerLogs = (
  ports: LogPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<LogPage>> =>
  logTool(
    ports,
    context,
    "signals.get_worker_logs",
    (value) => ({ ...checkWorkerLogs(value), limit: MAX_PAGE, cursor: null }),
    args,
  );

// Security events

export const EVENT_KINDS = [
  ...["block", "challenge", "jschallenge", "managed_challenge", "log", "skip", "allow"],
  "other",
] as const;
type EventKind = (typeof EVENT_KINDS)[number];
const EVENT_SOURCES = [
  ...["firewallCustom", "firewallManaged", "firewallRules", "ratelimit", "botFight", "l7ddos"],
  ...["securityLevel", "other"],
] as const;

export interface SecurityQuery {
  readonly zoneAlias: string;
  readonly scopeAlias: string;
  readonly window: Window;
  readonly eventKinds: readonly EventKind[];
  readonly limit: number;
}
export const SECURITY_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["zoneAlias", "scopeAlias", "window", "eventKinds", "limit"],
  properties: {
    zoneAlias: ALIAS_SCHEMA,
    scopeAlias: ALIAS_SCHEMA,
    window: WINDOW_SCHEMA,
    eventKinds: {
      type: "array",
      items: { enum: [...EVENT_KINDS] },
      minItems: 1,
      maxItems: EVENT_KINDS.length,
      uniqueItems: true,
    },
    limit: { type: "integer", minimum: 1, maximum: MAX_PAGE },
  },
} satisfies Schema;
const checkSecurityQuery = compileSchema<SecurityQuery>(SECURITY_QUERY_SCHEMA);
export const SECURITY_INSPECT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["zoneAlias", "scopeAlias", "window"],
  properties: { zoneAlias: ALIAS_SCHEMA, scopeAlias: ALIAS_SCHEMA, window: WINDOW_SCHEMA },
} satisfies Schema;
const checkInspect =
  compileSchema<Pick<SecurityQuery, "zoneAlias" | "scopeAlias" | "window">>(
    SECURITY_INSPECT_SCHEMA,
  );

export interface SecurityEvent {
  readonly at: string;
  readonly kind: EventKind;
  readonly source: (typeof EVENT_SOURCES)[number];
}
export interface SecurityEvents {
  readonly events: readonly SecurityEvent[];
  /** Events per kind and source, in the rows that were read. */
  readonly counts: readonly { kind: EventKind; source: string; count: number }[];
  readonly signals: readonly Signal[];
}
export const SECURITY_EVENTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["events", "counts", "signals"],
  properties: {
    events: {
      type: "array",
      maxItems: MAX_PAGE,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["at", "kind", "source"],
        properties: {
          at: { type: "string" },
          kind: { enum: [...EVENT_KINDS] },
          source: { enum: [...EVENT_SOURCES] },
        },
      },
    },
    counts: {
      type: "array",
      maxItems: EVENT_KINDS.length * EVENT_SOURCES.length,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "source", "count"],
        properties: {
          kind: { enum: [...EVENT_KINDS] },
          source: { enum: [...EVENT_SOURCES] },
          count: { type: "integer", minimum: 1 },
        },
      },
    },
    signals: { type: "array", items: SIGNAL_SCHEMA, maxItems: 1 },
  },
} satisfies Schema;
export const SECURITY_EVENTS_OUTCOME_SCHEMA = outcomeSchema(SECURITY_EVENTS_SCHEMA);

const short = { type: "string", maxLength: 64 } as const;
const zoneData = (inner: Schema): Schema => ({
  type: "object",
  additionalProperties: false,
  required: ["viewer"],
  properties: {
    viewer: {
      type: "object",
      additionalProperties: false,
      required: ["zones"],
      properties: { zones: { type: "array", minItems: 1, maxItems: 1, items: inner } },
    },
  },
});
const closedObject = (properties: Record<string, object>): Schema => ({
  ...{ type: "object", additionalProperties: false, required: Object.keys(properties), properties },
});
interface ZoneData<T> {
  readonly viewer: { readonly zones: readonly [T] };
}
const checkSecuritySettings = responseSchema<
  ZoneData<{
    settings: {
      dataset: {
        enabled: boolean;
        availableFields: string[];
        maxDuration: number;
        maxPageSize: number;
        notOlderThan: number;
      };
    };
  }>
>(
  zoneData(
    closedObject({
      settings: closedObject({
        dataset: closedObject({
          enabled: { type: "boolean" },
          availableFields: { type: "array", maxItems: 2000, items: { type: "string" } },
          maxDuration: { type: "integer", minimum: 0 },
          maxPageSize: { type: "integer", minimum: 0 },
          notOlderThan: { type: "integer", minimum: 0 },
        }),
      }),
    }),
  ),
);
const checkSecurityRows = responseSchema<
  ZoneData<{ rows: { datetime: string; action: string; source: string }[] }>
>(
  zoneData(
    closedObject({
      rows: {
        type: "array",
        maxItems: MAX_PAGE,
        items: closedObject({
          datetime: {
            type: "string",
            pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?Z$",
          },
          action: short,
          source: short,
        }),
      },
    }),
  ),
);

const securityTool = (
  ports: SignalPorts,
  context: unknown,
  operationId: string,
  check: (args: unknown) => SecurityQuery,
  args: unknown,
  withEvents: boolean,
): Promise<Outcome<SecurityEvents>> =>
  runTool(ports, context, { operationId, maxCalls: 2, check }, args, async (reader, query) => {
    const window = parseWindow(query.window, { maxMs: 3 * DAY });
    const { zoneAlias: alias, scopeAlias, eventKinds, limit } = query;
    const { ref } = reader.resolve({ kind: "zone", alias, scopeAlias });
    const report = (
      rows: readonly SecurityEvent[] | null,
      gap: GapReason | null,
      source: Source,
    ) => {
      const events = (rows ?? []).filter(({ kind }) => eventKinds.includes(kind));
      const tally = new Map<string, { kind: EventKind; source: string; count: number }>();
      for (const { kind, source: by } of events) {
        const key = `${kind}/${by}`;
        tally.set(key, { kind, source: by, count: (tally.get(key)?.count ?? 0) + 1 });
      }
      const signals = [
        toSignal(
          reader.context,
          "security.events",
          alias,
          window,
          {
            value: rows === null ? null : events.length,
            gap,
            sampling: { method: "adaptive", interval: null },
          },
          source,
        ),
      ];
      const counts = [...tally.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => c);
      return reader.finish<SecurityEvents>(
        { events: withEvents ? events : [], counts, signals },
        { gaps: signalGaps(signals), items: events.length, measured: rows !== null },
      );
    };
    const settings = await reader.read(
      { operationId: "signals.security_events.settings", target: ref },
      (data) => checkSecuritySettings(data).viewer.zones[0].settings.dataset,
    );
    if (settings.gap !== null) return report(null, settings.gap, settings.source);
    const { enabled, availableFields, maxDuration, maxPageSize, notOlderThan } = settings.data;
    if (!enabled) return report(null, "not_entitled", settings.source);
    if (!["datetime", "action", "source"].every((field) => availableFields.includes(field))) {
      return report(null, "schema_drift", settings.source);
    }
    const [start, end] = [toMs(window.start), toMs(window.end)];
    // The newest part is read when the plan does not allow all of it.
    const oldest = Math.max(start, reader.now - notOlderThan * 1000);
    if (oldest >= end) return report(null, "retention", settings.source);
    const from = Math.max(oldest, end - maxDuration * 1000);
    const page = Math.min(limit, maxPageSize);
    if (from >= end || page < 1) return report(null, "unsupported", settings.source);
    const answer = await reader.read(
      {
        operationId: "signals.security_events.list",
        target: ref,
        params: { start: toIso(from), end: window.end, limit: page },
      },
      (data) => checkSecurityRows(data).viewer.zones[0].rows,
    );
    if (answer.gap !== null) return report(null, answer.gap, answer.source);
    const times = answer.data.map(({ datetime }) => Date.parse(datetime));
    if (times.some((at) => !(at >= from && at < end))) {
      return report(null, "scope_mismatch", answer.source);
    }
    const rows = answer.data.map(({ datetime, action, source }): SecurityEvent => ({
      at: toIso(Date.parse(datetime)),
      kind: known(EVENT_KINDS, action, "other"),
      source: known(EVENT_SOURCES, source, "other"),
    }));
    const gap: GapReason | null =
      rows.length >= page
        ? "truncated"
        : oldest > start
          ? "retention"
          : from > start
            ? "unsupported"
            : end > reader.now - SETTLING_MS
              ? "settling"
              : null;
    // This dataset was readable, so an empty answer is a count of none, as far as sampled.
    return report(rows, gap, answer.source);
  });

/** Security events of a zone as time, kind and source. */
export const querySecurityEvents = (
  ports: SignalPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<SecurityEvents>> =>
  securityTool(ports, context, "signals.query_security_events", checkSecurityQuery, args, true);

/** The counts only. */
export const inspectSecurityEvents = (
  ports: SignalPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<SecurityEvents>> =>
  securityTool(
    ports,
    context,
    "signals.inspect_security_events",
    (value) => ({ ...checkInspect(value), eventKinds: EVENT_KINDS, limit: MAX_PAGE }),
    args,
    false,
  );

// Build diagnostics

export interface BuildDiagnosis {
  readonly change: Change;
  readonly startedAt: string | null;
  readonly log: {
    /** Null when the log could be read. */
    readonly gap: GapReason | null;
    readonly lines: number;
    /** Lines per category of failure, with the first line number of each. */
    readonly findings: readonly { category: LogCategory; count: number; firstLine: number }[];
  };
}
export const BUILD_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["buildAlias", "scopeAlias"],
  properties: { buildAlias: ALIAS_SCHEMA, scopeAlias: ALIAS_SCHEMA },
} satisfies Schema;
const checkBuildQuery = compileSchema<{ buildAlias: string; scopeAlias: string }>(
  BUILD_QUERY_SCHEMA,
);
export const BUILD_DIAGNOSIS_SCHEMA = closedObject({
  change: CHANGE_SCHEMA,
  startedAt: { type: ["string", "null"] },
  log: closedObject({
    gap: { enum: [...SIGNAL_SCHEMA.properties.coverage.properties.reason.enum] },
    lines: { type: "integer", minimum: 0 },
    findings: {
      type: "array",
      maxItems: LOG_CATEGORIES.length,
      items: closedObject({
        category: { enum: [...LOG_CATEGORIES] },
        count: { type: "integer", minimum: 1 },
        firstLine: { type: "integer", minimum: 1 },
      }),
    },
  }),
});
export const BUILD_DIAGNOSIS_OUTCOME_SCHEMA = outcomeSchema(BUILD_DIAGNOSIS_SCHEMA);

const instant = {
  type: ["string", "null"],
  pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?Z$",
} as const;
const checkBuild = responseSchema<{
  build_uuid: string;
  status: string;
  build_outcome: string | null;
  created_on: string | null;
  running_on: string | null;
  stopped_on: string | null;
}>(
  closedObject({
    build_uuid: short,
    status: { enum: ["queued", "initializing", "running", "stopped"] },
    build_outcome: { enum: ["success", "fail", "skipped", "cancelled", "terminated", null] },
    ...{ created_on: instant, running_on: instant, stopped_on: instant },
  }),
);
const checkLines = responseSchema<{ lines: [number, string][]; truncated: boolean }>({
  type: "object",
  additionalProperties: false,
  required: ["lines", "truncated"],
  properties: {
    truncated: { type: "boolean" },
    lines: {
      type: "array",
      maxItems: 10_000,
      items: { type: "array", minItems: 2, maxItems: 2, items: { type: ["number", "string"] } },
    },
  },
});
const LOG_PAGES = 5;
const isoOrNull = (value: string | null) => (value === null ? null : toIso(Date.parse(value)));

/** One approved build: how it ended, for which commit, and which failures its log names. */
export const inspectBuild = (
  ports: SignalPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<BuildDiagnosis>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.inspect_build", maxCalls: 1 + LOG_PAGES, check: checkBuildQuery },
    args,
    async (reader, { buildAlias: alias, scopeAlias }) => {
      const { ref, ids } = reader.resolve({ kind: "worker_build", alias, scopeAlias });
      const build = await reader.read(
        { operationId: "signals.builds.get", target: ref },
        (data) => {
          const { build_trigger_metadata: trigger, ...rest } = pick(data, [
            ...["build_uuid", "status", "build_outcome", "created_on", "running_on", "stopped_on"],
            "build_trigger_metadata",
          ]);
          const record = checkBuild(rest);
          const commit = orEmpty(trigger, ["commit_hash"])["commit_hash"];
          const revision =
            typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
          return { record, revision };
        },
      );
      if (build.gap !== null) return reader.failFirst();
      if (build.data.record.build_uuid !== ids["build_uuid"]) {
        throw new ConnectorError("malformed_response", "the answer is about another build");
      }
      const { record, revision } = build.data;
      const log = await readBuildLog(reader, ref);
      const { build_outcome: outcome } = record;
      const change = parseChange({
        ...{ version: 1, project: reader.context.projectKey, kind: "build", alias, revision },
        environment: reader.context.environment,
        at: isoOrNull(record.stopped_on ?? record.created_on) ?? build.source.observedAt,
        status: outcome === "success" ? "succeeded" : outcome === "fail" ? "failed" : "unknown",
        log: log.gap === null || log.gap === "truncated" ? "available" : "unavailable",
        receiptRef: build.source.receiptRef,
        evidenceClass: build.source.evidenceClass,
      });
      return reader.finish<BuildDiagnosis>(
        { change, startedAt: isoOrNull(record.running_on), log },
        {
          gaps: [
            ...(log.gap === null ? [] : [`build log: ${log.gap}`]),
            ...(revision === null ? ["build commit: not_found"] : []),
          ],
          items: log.lines,
          measured: true,
        },
      );
    },
  );

async function readBuildLog(
  reader: Reader,
  target: ReturnType<Reader["resolve"]>["ref"],
): Promise<BuildDiagnosis["log"]> {
  const findings = new Map<LogCategory, { count: number; firstLine: number }>();
  let lines = 0;
  let cursor: string | undefined;
  let gap: GapReason | null = null;
  for (;;) {
    const page = await reader.read(
      {
        operationId: "signals.build_logs.get",
        target,
        ...(cursor === undefined ? {} : { params: { cursor } }),
      },
      (data) => {
        const { cursor: next, ...rest } = pick(data, ["cursor", "lines", "truncated"]);
        return { ...checkLines(rest), next: typeof next === "string" && next !== "" ? next : null };
      },
    );
    if (page.gap !== null) {
      // Lines already read stay useful. The log is then cut off and not absent.
      gap = lines > 0 ? "truncated" : page.gap;
      break;
    }
    for (const [, text] of page.data.lines) {
      lines += 1;
      const category = categorize(text);
      if (!FAILURE_CATEGORIES.has(category)) continue;
      const known = findings.get(category);
      findings.set(category, {
        count: (known?.count ?? 0) + 1,
        firstLine: known?.firstLine ?? lines,
      });
    }
    if (page.data.truncated) gap = "truncated";
    if (page.data.next === null) {
      if (lines === 0) gap ??= "no_rows";
      break;
    }
    if (page.data.next === cursor) {
      gap = "malformed";
      break;
    }
    cursor = page.data.next;
  }
  return {
    gap,
    lines,
    findings: [...findings].map(([category, found]) => ({ category, ...found })),
  };
}
