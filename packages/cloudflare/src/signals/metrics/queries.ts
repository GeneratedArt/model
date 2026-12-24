import {
  graphqlEntries,
  signalOperation,
  type SignalOperation,
  HOUR,
  MINUTE,
} from "../contracts/index.ts";
import type { MetricKind } from "../contracts/index.ts";

// GraphQL is sent only as one of the texts below. Callers choose a metric, a bucket and a
// window. No part of a query comes from an argument.

export const GRANULARITY = { minute: MINUTE, hour: HOUR } as const;
export type Granularity = keyof typeof GRANULARITY;
const BUCKET = { minute: "datetimeMinute", hour: "datetimeHour" } as const;

interface DatasetSpec {
  readonly node: string;
  readonly scope: "account" | "zone";
  /** Variable that names the target, the filter it goes into, and its ID in the directory. */
  readonly target: { readonly variable: string; readonly id: string } | null;
  readonly fields: readonly string[];
  /** Selections besides the bucket, as they are written in the query. */
  readonly select: string;
  readonly dimensions: string;
  readonly filter: string;
  /** Dimension that repeats the target, so that a foreign row is noticed. */
  readonly echo: string | null;
  /** Largest number of rows one bucket can have. */
  readonly rowsPerBucket: number;
  readonly metrics: readonly MetricKind[];
}

const DATASETS = {
  worker_invocations: {
    node: "workersInvocationsAdaptive",
    scope: "account",
    target: { variable: "scriptName", id: "script_name" },
    fields: [
      ...["sum_requests", "sum_errors", "quantiles_cpuTimeP50", "quantiles_cpuTimeP99"],
      "dimensions_scriptName",
    ],
    select: "sum { requests errors } quantiles { cpuTimeP50 cpuTimeP99 }",
    dimensions: "scriptName",
    filter: "scriptName: $scriptName",
    echo: "scriptName",
    rowsPerBucket: 1,
    metrics: ["worker.requests", "worker.errors", "worker.cpu_p50", "worker.cpu_p99"],
  },
  queue_operations: {
    node: "queueMessageOperationsAdaptiveGroups",
    scope: "account",
    target: { variable: "queueId", id: "queue_id" },
    fields: [
      ...["count", "avg_lagTime", "dimensions_queueId", "dimensions_actionType"],
      "dimensions_outcome",
    ],
    select: "count avg { lagTime }",
    dimensions: "queueId actionType outcome",
    filter: "queueId: $queueId",
    echo: "queueId",
    // Three actions times three outcomes, plus none.
    rowsPerBucket: 12,
    metrics: [
      ...(["queue.written", "queue.consumed", "queue.dead_lettered"] as const),
      ...(["queue.delivery_failed", "queue.lag"] as const),
    ],
  },
  queue_backlog: {
    node: "queueBacklogAdaptiveGroups",
    scope: "account",
    target: { variable: "queueId", id: "queue_id" },
    fields: ["avg_messages", "dimensions_queueId"],
    select: "avg { messages }",
    dimensions: "queueId",
    filter: "queueId: $queueId",
    echo: "queueId",
    rowsPerBucket: 1,
    metrics: ["queue.backlog"],
  },
  queue_consumers: {
    node: "queueConsumerMetricsAdaptiveGroups",
    scope: "account",
    target: { variable: "queueId", id: "queue_id" },
    fields: ["avg_concurrency", "dimensions_queueId"],
    select: "avg { concurrency }",
    dimensions: "queueId",
    filter: "queueId: $queueId",
    echo: "queueId",
    rowsPerBucket: 1,
    metrics: ["queue.concurrency"],
  },
  zone_requests: {
    node: "httpRequestsAdaptiveGroups",
    scope: "zone",
    target: null,
    fields: ["count", "avg_sampleInterval"],
    select: "count avg { sampleInterval }",
    dimensions: "",
    filter: 'requestSource: "eyeball"',
    echo: null,
    rowsPerBucket: 1,
    metrics: ["zone.requests"],
  },
  zone_errors: {
    node: "httpRequestsAdaptiveGroups",
    scope: "zone",
    target: null,
    fields: ["count", "avg_sampleInterval"],
    select: "count avg { sampleInterval }",
    dimensions: "",
    filter: 'requestSource: "eyeball", edgeResponseStatus_geq: 500',
    echo: null,
    rowsPerBucket: 1,
    metrics: ["zone.http_5xx"],
  },
} as const satisfies Record<string, DatasetSpec>;

export type DatasetName = keyof typeof DATASETS;
export const DATASET_NAMES = Object.keys(DATASETS) as DatasetName[];
export const dataset = (name: DatasetName): DatasetSpec => DATASETS[name];

/** Fields the settings node must list before the query is sent. */
export const requiredFields = (name: DatasetName, granularity: Granularity): string[] => [
  ...DATASETS[name].fields,
  `dimensions_${BUCKET[granularity]}`,
];

export const queryId = (name: DatasetName, granularity: Granularity): string =>
  `signals.${name}.by_${granularity}`;
export const settingsId = (name: DatasetName): string => `signals.${name}.settings`;

const scoped = (spec: DatasetSpec, variables: string, body: string): string => {
  const [node, tag] = spec.scope === "account" ? ["accounts", "accountTag"] : ["zones", "zoneTag"];
  return `($${tag}: string!${variables}) { viewer { ${node}(filter: { ${tag}: $${tag} }) { ${body} } } }`;
};

const queryText = (spec: DatasetSpec, granularity: Granularity): string => {
  const bucket = BUCKET[granularity];
  const target = spec.target === null ? "" : `, $${spec.target.variable}: string!`;
  const dimensions = `dimensions { bucket: ${bucket} ${spec.dimensions}`.trimEnd();
  return `query${scoped(
    spec,
    `${target}, $start: Time!, $end: Time!, $limit: uint64!`,
    `rows: ${spec.node}(limit: $limit, orderBy: [${bucket}_ASC], filter: { ${spec.filter}, datetime_geq: $start, datetime_lt: $end }) { ${spec.select} ${dimensions} } }`,
  )}`;
};

const settingsText = (spec: DatasetSpec): string =>
  `query${scoped(
    spec,
    "",
    `settings { dataset: ${spec.node} { enabled availableFields maxDuration maxPageSize notOlderThan } }`,
  )}`;

/** The complete list of GraphQL texts, by operation ID. The transport sends nothing else. */
export const GRAPHQL_QUERIES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    DATASET_NAMES.flatMap((name) => [
      [settingsId(name), settingsText(DATASETS[name])],
      ...(["minute", "hour"] as const).map((granularity) => [
        queryId(name, granularity),
        queryText(DATASETS[name], granularity),
      ]),
    ]),
  ) as Record<string, string>,
);

const graphql = (id: string, name: DatasetName): SignalOperation => {
  const { scope } = DATASETS[name];
  const named = scope === "zone" ? "zone" : name.startsWith("queue") ? "queue" : "worker";
  // What an account may read is not about one Worker or queue, and the query names neither.
  const isAboutAccount = scope === "account" && id === settingsId(name);
  const candidate = scope === "account" ? "Account Analytics Read" : "Analytics Read";
  return signalOperation(
    {
      id,
      transport: "graphql",
      method: "POST",
      path: id,
      scope,
      targetKind: isAboutAccount ? null : named,
      permissionCandidates: [candidate],
    },
    name === "queue_backlog" ? "conflict" : "absent",
    name === "queue_backlog"
      ? "the docs name this dataset both queueBacklog… and queuesBacklog…"
      : "POST /graphql is not in the API schema; the docs name the permission",
  );
};

export const METRIC_OPERATIONS: readonly SignalOperation[] = [
  ...DATASET_NAMES.flatMap((name) => [
    graphql(settingsId(name), name),
    graphql(queryId(name, "minute"), name),
    graphql(queryId(name, "hour"), name),
  ]),
  signalOperation(
    {
      id: "signals.queue_now.get",
      transport: "rest",
      method: "GET",
      path: "/accounts/{account_id}/queues/{queue_id}/metrics",
      scope: "account",
      targetKind: "queue",
      permissionCandidates: ["Queues Read"],
    },
    "documented",
    "an approximate reading of one moment",
  ),
  signalOperation(
    {
      id: "signals.health_checks.list",
      transport: "rest",
      method: "GET",
      path: "/zones/{zone_id}/healthchecks",
      scope: "zone",
      targetKind: "zone",
      permissionCandidates: ["Health Checks Read"],
      pagination: { mode: "page", maxPageSize: 50 },
      entitlement: "Pro, Business or Enterprise zone",
    },
    "documented",
    "a configured check that answers is not proof that the service works",
  ),
];

/** For the `extra` list of the shared manifest. */
export const METRIC_ENTRIES = graphqlEntries(METRIC_OPERATIONS, GRAPHQL_QUERIES);
