import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  outcomeSchema,
  type Outcome,
  type Schema,
} from "../../core/contracts/index.ts";
import {
  DAY,
  HOUR,
  isMeasured,
  listOf,
  parseWindow,
  pick,
  reconcile,
  responseSchema,
  runTool,
  SIGNAL_SCHEMA,
  signalGaps,
  toMs,
  toSignal,
  WINDOW_SCHEMA,
  windowOf,
  type Measurement,
  type MetricKind,
  type Reader,
  type Reading,
  type Signal,
  type SignalPorts,
  type Window,
} from "../contracts/index.ts";
import { readDataset, type Row } from "./dataset.ts";
import {
  dataset,
  DATASET_NAMES,
  GRANULARITY,
  type DatasetName,
  type Granularity,
} from "./queries.ts";

export { SETTLING_MS } from "../contracts/index.ts";
export { GRAPHQL_QUERIES, METRIC_ENTRIES, METRIC_OPERATIONS, type Granularity } from "./queries.ts";

const MAX_CALLS = 12;
/** Points in one reading, for code in this package that does not send them on. */
export const MAX_POINTS = 1500;
/** Points in the answer to a caller. With the longest names they stay below 256 KiB. */
export const MAX_ANSWER_POINTS = 360;
const MAX_WINDOW = { minute: 6 * HOUR, hour: 31 * DAY } as const;

const POINT = ["queue.backlog_now", "queue.oldest_message_age"] as const;
export const WORKER_METRICS = [
  ...(["worker.requests", "worker.errors", "worker.cpu_p50", "worker.cpu_p99"] as const),
  "worker.http_5xx",
] as const;
export const QUEUE_METRICS = [
  ...(["queue.written", "queue.consumed", "queue.dead_lettered", "queue.delivery_failed"] as const),
  ...(["queue.lag", "queue.backlog", "queue.concurrency"] as const),
  ...POINT,
] as const;

const metricList = (names: readonly string[]) =>
  ({
    type: "array",
    items: { enum: [...names] },
    minItems: 1,
    maxItems: names.length,
    uniqueItems: true,
  }) as const;
const query = (alias: string, names: readonly string[]) =>
  ({
    type: "object",
    additionalProperties: false,
    required: [alias, "scopeAlias", "metricNames", "window", "granularity"],
    properties: {
      [alias]: ALIAS_SCHEMA,
      scopeAlias: ALIAS_SCHEMA,
      metricNames: metricList(names),
      window: WINDOW_SCHEMA,
      granularity: { enum: ["minute", "hour"] },
    },
  }) satisfies Schema;

interface QueryArgs {
  /** Account the resource belongs to. */
  readonly scopeAlias: string;
  readonly window: Window;
  readonly granularity: Granularity;
}
export interface WorkerQuery extends QueryArgs {
  readonly workerAlias: string;
  readonly metricNames: readonly (typeof WORKER_METRICS)[number][];
}
export interface QueueQuery extends QueryArgs {
  readonly queueAlias: string;
  readonly metricNames: readonly (typeof QUEUE_METRICS)[number][];
}
export interface SignalList {
  readonly signals: readonly Signal[];
}

export const WORKER_QUERY_SCHEMA = query("workerAlias", WORKER_METRICS);
export const QUEUE_QUERY_SCHEMA = query("queueAlias", QUEUE_METRICS);
export const SIGNAL_LIST_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["signals"],
  properties: { signals: { type: "array", items: SIGNAL_SCHEMA, maxItems: MAX_POINTS } },
} satisfies Schema;
export const SIGNAL_LIST_OUTCOME_SCHEMA = outcomeSchema(SIGNAL_LIST_SCHEMA);

const checkWorker = compileSchema<WorkerQuery>(WORKER_QUERY_SCHEMA);
const checkQueue = compileSchema<QueueQuery>(QUEUE_QUERY_SCHEMA);

const unknownRate = { method: "adaptive", interval: null } as const;
const countWhere = (rows: readonly Row[], keep: (d: Row["dimensions"]) => boolean): number =>
  rows.reduce((sum, row) => sum + (keep(row.dimensions) ? (row.count ?? 0) : 0), 0);
const isDelete = (outcome: string) => (d: Row["dimensions"]) =>
  d.actionType === "DeleteMessage" && d.outcome === outcome;

const ACTIONS = new Set(["WriteMessage", "ReadMessage", "DeleteMessage"]);
const DELETE_OUTCOMES = new Set(["success", "dlq", "fail"]);
/** A name nobody here knows could be any of the counts, so none of them can be trusted. */
const isFamiliar = ({ dimensions: { actionType, outcome } }: Row): boolean =>
  actionType === undefined ||
  (ACTIONS.has(actionType) &&
    (actionType !== "DeleteMessage" || DELETE_OUTCOMES.has(outcome ?? "")));

/** How a bucket's rows become one value. The rows exist, so a count of none is a real zero. */
const MEASURE: Partial<Record<MetricKind, (rows: readonly Row[]) => number | null>> = {
  "worker.requests": ([row]) => row?.sum?.requests ?? null,
  "worker.errors": ([row]) => row?.sum?.errors ?? null,
  "worker.cpu_p50": ([row]) => row?.quantiles?.cpuTimeP50 ?? null,
  "worker.cpu_p99": ([row]) => row?.quantiles?.cpuTimeP99 ?? null,
  "queue.written": (rows) => countWhere(rows, (d) => d.actionType === "WriteMessage"),
  "queue.consumed": (rows) => countWhere(rows, isDelete("success")),
  "queue.dead_lettered": (rows) => countWhere(rows, isDelete("dlq")),
  "queue.delivery_failed": (rows) => countWhere(rows, isDelete("fail")),
  "queue.lag": (rows) => {
    const reads = rows.filter((row) => row.dimensions.actionType === "ReadMessage");
    const messages = countWhere(reads, () => true);
    if (messages === 0) return null;
    return reads.reduce((sum, r) => sum + (r.avg?.lagTime ?? 0) * (r.count ?? 0), 0) / messages;
  },
  "queue.backlog": ([row]) => row?.avg?.messages ?? null,
  "queue.concurrency": ([row]) => row?.avg?.concurrency ?? null,
  "zone.requests": ([row]) => row?.count ?? null,
  "zone.http_5xx": ([row]) => row?.count ?? null,
};

function checkWindow(
  reader: Reader,
  args: QueryArgs,
  metrics: number,
  maxPoints = MAX_ANSWER_POINTS,
): Window {
  const step = GRANULARITY[args.granularity];
  const window = parseWindow(args.window, { maxMs: MAX_WINDOW[args.granularity], alignMs: step });
  if (toMs(window.end) > reader.now + step) {
    throw new ConnectorError("invalid_request", "/window: ends in the future");
  }
  if (((toMs(window.end) - toMs(window.start)) / step) * metrics > maxPoints) {
    throw new ConnectorError("invalid_request", `/window: more_than_${maxPoints}_points`);
  }
  return window;
}

type Target = ReturnType<Reader["resolve"]>;

async function datasetSignals(
  reader: Reader,
  name: DatasetName,
  target: Target,
  kinds: readonly MetricKind[],
  window: Window,
  granularity: Granularity,
): Promise<Signal[]> {
  const buckets = await readDataset(reader, name, target, window, granularity);
  return buckets.flatMap(({ window: one, rows: found, gap: missing, source }) => {
    const drifted = found !== null && !found.every(isFamiliar);
    const [rows, gap] = drifted ? [null, "schema_drift" as const] : [found, missing];
    return kinds.map((kind) => {
      const interval = rows?.[0]?.avg?.sampleInterval;
      const sampling =
        interval === undefined ? unknownRate : ({ method: "adaptive", interval } as const);
      const value = rows === null ? null : (MEASURE[kind]?.(rows) ?? null);
      return toSignal(
        reader.context,
        kind,
        target.ref.alias,
        one,
        { value, gap, sampling },
        source,
      );
    });
  });
}

async function readAll(
  reader: Reader,
  target: Target,
  kinds: readonly MetricKind[],
  window: Window,
  granularity: Granularity,
): Promise<Signal[]> {
  const signals: Signal[] = [];
  for (const name of DATASET_NAMES) {
    const wanted = kinds.filter((kind) =>
      (dataset(name).metrics as readonly string[]).includes(kind),
    );
    if (wanted.length > 0) {
      signals.push(...(await datasetSignals(reader, name, target, wanted, window, granularity)));
    }
  }
  return signals;
}

const finish = (reader: Reader, signals: readonly Signal[]): Outcome<SignalList> => {
  const list = reconcile(signals);
  return reader.finish(
    { signals: list },
    { gaps: signalGaps(list), items: list.length, measured: isMeasured(list) },
  );
};

/** Metrics of one Worker, per bucket. */
export const queryWorkerAnalytics = (
  ports: SignalPorts,
  context: unknown,
  args: unknown,
  maxPoints = MAX_ANSWER_POINTS,
): Promise<Outcome<SignalList>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.query_worker_analytics", maxCalls: MAX_CALLS, check: checkWorker },
    args,
    async (reader, query) => {
      const window = checkWindow(reader, query, query.metricNames.length, maxPoints);
      const { workerAlias: alias, scopeAlias, metricNames, granularity } = query;
      const target = reader.resolve({ kind: "worker", alias, scopeAlias });
      const signals = await readAll(reader, target, metricNames, window, granularity);
      if (metricNames.includes("worker.http_5xx")) {
        // This dataset has the status of an invocation and not the HTTP status of a response.
        signals.push(unsupported(reader, "worker.http_5xx", alias, window));
      }
      return finish(reader, signals);
    },
  );

function unsupported(reader: Reader, kind: MetricKind, alias: string, window: Window): Signal {
  const nothing = { value: null, gap: "unsupported", sampling: unknownRate } as const;
  return toSignal(reader.context, kind, alias, window, nothing, reader.local());
}

/** A reading of one moment, as the shortest window that ends with it. */
const moment = (observedAt: string): Window => windowOf(toMs(observedAt) - 1, toMs(observedAt));
const approximate = { method: "unknown", interval: null } as const;
const unsampled = { method: "none", interval: 1 } as const;

const checkNow = responseSchema<{
  backlog_count: number;
  oldest_message_timestamp_ms: number;
}>({
  type: "object",
  additionalProperties: false,
  required: ["backlog_count", "oldest_message_timestamp_ms"],
  properties: {
    backlog_count: { type: "integer", minimum: 0 },
    oldest_message_timestamp_ms: { type: "integer", minimum: 0 },
  },
});

async function queueNow(
  reader: Reader,
  target: Target,
  kinds: readonly MetricKind[],
): Promise<Signal[]> {
  const answer = await reader.read(
    { operationId: "queues.metrics.get", target: target.ref },
    (data) => checkNow(pick(data, ["backlog_count", "oldest_message_timestamp_ms"])),
  );
  const { source, gap } = answer;
  const at = toMs(source.observedAt);
  const oldest = answer.data?.oldest_message_timestamp_ms ?? 0;
  const readings: Record<(typeof POINT)[number], Pick<Measurement, "value" | "gap">> = {
    "queue.backlog_now": { value: answer.data?.backlog_count ?? null, gap },
    // The provider sends 0 when it does not know, which is not an age of 56 years.
    "queue.oldest_message_age":
      oldest === 0
        ? { value: null, gap: gap ?? "inconclusive" }
        : { value: Math.max(0, at - oldest), gap: null },
  };
  return POINT.filter((kind) => kinds.includes(kind)).map((kind) =>
    toSignal(
      reader.context,
      kind,
      target.ref.alias,
      moment(source.observedAt),
      { ...readings[kind], sampling: approximate },
      source,
    ),
  );
}

/** Metrics of one queue. Silence from the provider is a gap and never a healthy queue. */
export const queryQueueMetrics = (
  ports: SignalPorts,
  context: unknown,
  args: unknown,
  maxPoints = MAX_ANSWER_POINTS,
): Promise<Outcome<SignalList>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.query_queue_metrics", maxCalls: MAX_CALLS, check: checkQueue },
    args,
    async (reader, query) => {
      const window = checkWindow(reader, query, query.metricNames.length, maxPoints);
      const { queueAlias: alias, scopeAlias, metricNames, granularity } = query;
      const target = reader.resolve({ kind: "queue", alias, scopeAlias });
      const signals = await readAll(reader, target, metricNames, window, granularity);
      if (POINT.some((kind) => metricNames.includes(kind))) {
        signals.push(...(await queueNow(reader, target, metricNames)));
      }
      return finish(reader, signals);
    },
  );

const CHECK_KEYS = ["id", "status", "suspended"] as const;
const checkHealthRow = responseSchema<{ id: string; status: string; suspended?: boolean }>({
  type: "object",
  additionalProperties: false,
  required: ["id", "status"],
  properties: {
    id: { type: "string", maxLength: 64 },
    status: { enum: ["unknown", "healthy", "unhealthy", "suspended"] },
    suspended: { type: "boolean" },
  },
});

/** Counts the granted health checks of a zone. Addresses and failure texts are left out. */
async function healthChecks(reader: Reader, zone: Target): Promise<Signal[]> {
  const answer: Reading<ReturnType<typeof checkHealthRow>[]> = await reader.read(
    {
      operationId: "health_checks.list",
      // A zone is its own scope.
      target: { ...zone.ref, scopeAlias: zone.ref.alias },
      limit: 50,
    },
    (data) => listOf(data, 50).map((row) => checkHealthRow(pick(row, CHECK_KEYS))),
  );
  const { source } = answer;
  const own = (answer.data ?? []).filter(
    ({ id }) => reader.aliasOf("health_check", zone.ref.alias, id) !== null,
  );
  const active = own.filter(
    (c) => c.suspended !== true && (c.status === "healthy" || c.status === "unhealthy"),
  );
  // A full page may leave out more checks of this project.
  const cut = (answer.data ?? []).length === 50;
  const gap =
    answer.gap ?? (active.length === own.length && own.length > 0 && !cut ? null : "inconclusive");
  const values = {
    "health.checks": active.length,
    "health.checks_unhealthy": active.filter((c) => c.status === "unhealthy").length,
  };
  return (["health.checks", "health.checks_unhealthy"] as const).map((kind) =>
    toSignal(
      reader.context,
      kind,
      zone.ref.alias,
      moment(source.observedAt),
      { value: active.length === 0 ? null : values[kind], gap, sampling: unsampled },
      source,
    ),
  );
}

export const HEALTH_KINDS = ["worker", "queue", "zone"] as const;
export interface HealthQuery {
  readonly resourceKind: (typeof HEALTH_KINDS)[number];
  readonly resourceAlias: string;
  /** The account, or for a zone the account it is in. */
  readonly scopeAlias: string;
  readonly window: Window;
}
export const HEALTH_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["resourceKind", "resourceAlias", "scopeAlias", "window"],
  properties: {
    resourceKind: { enum: [...HEALTH_KINDS] },
    resourceAlias: ALIAS_SCHEMA,
    scopeAlias: ALIAS_SCHEMA,
    window: WINDOW_SCHEMA,
  },
} satisfies Schema;
const checkHealth = compileSchema<HealthQuery>(HEALTH_QUERY_SCHEMA);

/** There is no word for healthy here. Seeing no problem is the most that a read can say. */
export interface ServiceHealth {
  readonly assessment: "problem_observed" | "no_problem_observed" | "unknown";
  readonly problems: readonly string[];
  readonly signals: readonly Signal[];
}
export const SERVICE_HEALTH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["assessment", "problems", "signals"],
  properties: {
    assessment: { enum: ["problem_observed", "no_problem_observed", "unknown"] },
    problems: {
      type: "array",
      items: { enum: [...Object.keys(MEASURE), "health.checks_unhealthy"] },
    },
    signals: SIGNAL_LIST_SCHEMA.properties.signals,
  },
} satisfies Schema;
export const SERVICE_HEALTH_OUTCOME_SCHEMA = outcomeSchema(SERVICE_HEALTH_SCHEMA);

/** Share of failures that counts as a problem, once there are enough events to tell. */
export const PROBLEM_RATIO = 0.05;
export const MIN_EVENTS = 20;

const HEALTH_METRICS = {
  worker: ["worker.requests", "worker.errors"],
  queue: ["queue.written", "queue.consumed", "queue.dead_lettered", "queue.delivery_failed"],
  zone: ["zone.requests", "zone.http_5xx"],
} as const satisfies Record<HealthQuery["resourceKind"], readonly MetricKind[]>;

const sumOf = (signals: readonly Signal[], kind: MetricKind): number =>
  signals.reduce((sum, s) => sum + (s.kind === kind ? (s.value ?? 0) : 0), 0);

interface Share {
  readonly bad: number;
  readonly all: number;
}
/** Null when there are too few events to tell. */
const isProblem = ({ bad, all }: Share): boolean | null =>
  all < MIN_EVENTS ? (bad > 0 ? null : false) : bad / all >= PROBLEM_RATIO;

/**
 * Judges every hour and the whole window. An average over the window alone would hide an outage
 * that has just begun.
 */
function assess(signals: readonly Signal[]): Pick<ServiceHealth, "assessment" | "problems"> {
  const hours = new Map<string, Signal[]>();
  for (const signal of signals) {
    const list = hours.get(signal.windowStart);
    if (list === undefined) hours.set(signal.windowStart, [signal]);
    else list.push(signal);
  }
  const spans = [...hours.values(), signals];
  const problems = new Set<MetricKind>();
  let unsure = false;
  const judge = (kind: MetricKind, share: (sum: (kind: MetricKind) => number) => Share) => {
    for (const span of spans) {
      const verdict = isProblem(share((one) => sumOf(span, one)));
      if (verdict === true) problems.add(kind);
      if (verdict === null) unsure = true;
    }
  };
  judge("worker.errors", (sum) => ({ bad: sum("worker.errors"), all: sum("worker.requests") }));
  judge("zone.http_5xx", (sum) => ({ bad: sum("zone.http_5xx"), all: sum("zone.requests") }));
  judge("queue.delivery_failed", (sum) => {
    const bad = sum("queue.delivery_failed");
    return { bad, all: bad + sum("queue.consumed") + sum("queue.dead_lettered") };
  });
  for (const kind of ["queue.dead_lettered", "health.checks_unhealthy"] as const) {
    if (sumOf(signals, kind) > 0) problems.add(kind);
  }
  for (const span of spans) {
    const written = sumOf(span, "queue.written");
    const settled = sumOf(span, "queue.consumed") + sumOf(span, "queue.dead_lettered");
    // Some messages settle in the next hour, so a small difference is no finding by itself.
    if (written >= MIN_EVENTS && settled < written / 2) problems.add("queue.consumed");
    else if (settled < written * (1 - PROBLEM_RATIO)) unsure = true;
  }
  if (problems.size > 0) return { assessment: "problem_observed", problems: [...problems] };
  const complete = signals.every(({ coverage }) => coverage.state === "complete");
  const events = Math.max(
    ...(["worker.requests", "zone.requests", "queue.consumed"] as const).map((kind) =>
      sumOf(signals, kind),
    ),
  );
  const good = complete && !unsure && events >= MIN_EVENTS;
  return { assessment: good ? "no_problem_observed" : "unknown", problems: [] };
}

/** What was seen of one resource, hour by hour, and whether any of it is a problem. */
export const inspectServiceHealth = (
  ports: SignalPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<ServiceHealth>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.inspect_service_health", maxCalls: MAX_CALLS, check: checkHealth },
    args,
    async (reader, { resourceKind, resourceAlias, scopeAlias, window: asked }) => {
      const kinds = HEALTH_METRICS[resourceKind];
      const window = checkWindow(
        reader,
        { scopeAlias, window: asked, granularity: "hour" },
        kinds.length,
      );
      const target = reader.resolve({ kind: resourceKind, alias: resourceAlias, scopeAlias });
      const signals = await readAll(reader, target, kinds, window, "hour");
      if (resourceKind === "zone") signals.push(...(await healthChecks(reader, target)));
      const list = reconcile(fillQuietErrors(signals));
      return reader.finish(
        { ...assess(list), signals: list },
        { gaps: signalGaps(list), items: list.length, measured: isMeasured(list) },
      );
    },
  );

/**
 * The error query returns no row for an hour without errors. If the same hour has requests,
 * that silence is a measured zero. Otherwise it stays a gap.
 */
function fillQuietErrors(signals: readonly Signal[]): Signal[] {
  const requests = new Map(
    signals.filter((s) => s.kind === "zone.requests").map((s) => [s.windowStart, s]),
  );
  return signals.map((signal) => {
    const all = requests.get(signal.windowStart);
    return signal.kind === "zone.http_5xx" &&
      signal.coverage.reason === "no_rows" &&
      all !== undefined &&
      all.value !== null
      ? { ...signal, value: 0, sampling: all.sampling, coverage: all.coverage }
      : signal;
  });
}
