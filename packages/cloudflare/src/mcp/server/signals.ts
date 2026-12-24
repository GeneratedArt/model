import {
  ConnectorError,
  type Context,
  type OperationClient,
  type Outcome,
  type Schema,
} from "../../core/contracts/index.ts";
import {
  createManifest,
  type ManifestEntry,
  S3_OPERATIONS,
  SELECTIONS,
  UPSTREAM,
} from "../../core/operations/index.ts";
import {
  createIncidentReport,
  INCIDENT_QUERY_SCHEMA,
  type IncidentPorts,
  IncidentStore,
  inspectIncident,
  PACKET_SCHEMA,
  PACKETS_SCHEMA,
  REPORT_QUERY_SCHEMA,
} from "../../signals/incidents/index.ts";
import {
  getWorkerLogs,
  inspectSecurityEvents,
  LOG_PAGE_SCHEMA,
  LOG_QUERY_SCHEMA,
  queryLogs,
  querySecurityEvents,
  SECURITY_ENTRIES,
  SECURITY_EVENTS_SCHEMA,
  SECURITY_INSPECT_SCHEMA,
  SECURITY_QUERY_SCHEMA,
  WORKER_LOGS_SCHEMA,
} from "../../signals/logs/index.ts";
import {
  HEALTH_QUERY_SCHEMA,
  inspectServiceHealth,
  METRIC_ENTRIES,
  QUEUE_QUERY_SCHEMA,
  queryQueueMetrics,
  queryWorkerAnalytics,
  SERVICE_HEALTH_SCHEMA,
  SIGNAL_LIST_SCHEMA,
  WORKER_QUERY_SCHEMA,
} from "../../signals/metrics/index.ts";
import {
  COST_QUERY_SCHEMA,
  COST_REPORT_SCHEMA,
  inspectBilling,
  inspectUsage,
  USAGE_QUERY_SCHEMA,
  USAGE_REPORT_SCHEMA,
  type UsagePorts,
} from "../../signals/usage/index.ts";
import type { Adapter, OperationManifest, ToolDescriptor } from "../registry/index.ts";
import { asName } from "./inventory.ts";

/** The shared manifest with the queries of the signal lanes. Those are published as disabled. */
export const HOST_MANIFEST = createManifest(SELECTIONS, UPSTREAM, {
  extra: [...S3_OPERATIONS, ...METRIC_ENTRIES, ...SECURITY_ENTRIES],
});

export type SignalHost = Omit<IncidentPorts, "incidents"> &
  UsagePorts & {
    /** Changes with the caller's grant. Null without one. */
    readonly grantRevision: (context: Context) => string | null;
  };
type Run = (
  host: IncidentPorts & UsagePorts,
  context: Context,
  input: unknown,
) => Promise<Outcome<unknown>>;
interface SignalTool {
  readonly input: Schema;
  readonly output: Schema;
  /** Operations of the signal lanes. */
  readonly operations: readonly string[];
  readonly run: Run;
}

const dataset = (name: string) =>
  ["settings", "by_minute", "by_hour"].map((query) => `signals.${name}.${query}`);
const queues = ["queue_operations", "queue_backlog", "queue_consumers"].flatMap(dataset);
const zones = ["zone_requests", "zone_errors"].flatMap(dataset);
const workers = dataset("worker_invocations");
const events = ["signals.security_events.settings", "signals.security_events.list"];
const logs = ["signals.telemetry.query"];

/** A reference is opaque in this connector, and an incident is named by a digest. */
const byDigest = {
  ...INCIDENT_QUERY_SCHEMA,
  required: ["incidentDigest"],
  properties: { incidentDigest: INCIDENT_QUERY_SCHEMA.properties.incidentRef },
};

/** The tools of #85, #86, #87 and #91. */
const SIGNALS: Readonly<Record<string, SignalTool>> = {
  query_worker_analytics: {
    ...{ input: WORKER_QUERY_SCHEMA, output: SIGNAL_LIST_SCHEMA, operations: workers },
    run: queryWorkerAnalytics,
  },
  query_queue_metrics: {
    ...{ input: QUEUE_QUERY_SCHEMA, output: SIGNAL_LIST_SCHEMA },
    ...{ operations: [...queues, "signals.queue_now.get"], run: queryQueueMetrics },
  },
  inspect_service_health: {
    ...{ input: HEALTH_QUERY_SCHEMA, output: SERVICE_HEALTH_SCHEMA },
    operations: [...workers, ...queues, ...zones, "signals.health_checks.list"],
    run: inspectServiceHealth,
  },
  get_worker_logs: {
    ...{ input: WORKER_LOGS_SCHEMA, output: LOG_PAGE_SCHEMA, operations: logs },
    run: getWorkerLogs,
  },
  query_logs: {
    ...{ input: LOG_QUERY_SCHEMA, output: LOG_PAGE_SCHEMA, operations: logs, run: queryLogs },
  },
  inspect_security_events: {
    ...{ input: SECURITY_INSPECT_SCHEMA, output: SECURITY_EVENTS_SCHEMA, operations: events },
    run: inspectSecurityEvents,
  },
  query_security_events: {
    ...{ input: SECURITY_QUERY_SCHEMA, output: SECURITY_EVENTS_SCHEMA, operations: events },
    run: querySecurityEvents,
  },
  inspect_usage: {
    ...{ input: USAGE_QUERY_SCHEMA, output: USAGE_REPORT_SCHEMA, run: inspectUsage },
    operations: ["signals.usage.by_day", "signals.usage.by_zone"],
  },
  inspect_billing: {
    ...{ input: COST_QUERY_SCHEMA, output: COST_REPORT_SCHEMA, run: inspectBilling },
    operations: ["signals.cost.by_day"],
  },
  // These two read through the tools above, so each request is still checked by itself.
  create_incident_report: {
    ...{ input: REPORT_QUERY_SCHEMA, output: PACKETS_SCHEMA, operations: [] },
    run: createIncidentReport,
  },
  inspect_incident: {
    ...{ input: byDigest, output: PACKET_SCHEMA, operations: [] },
    run: (host, context, input) => {
      const { incidentDigest: incidentRef } = input as { incidentDigest: string };
      return inspectIncident(host, context, { incidentRef });
    },
  },
};
export const SIGNAL_TOOL_IDS = Object.keys(SIGNALS);

/**
 * Operations that the signal lanes and the shared manifest name differently. The transport checks
 * the request itself against the manifest, and it adds the filter for one Worker to a log query.
 */
const SAME: Readonly<Record<string, string>> = {
  "signals.queue_now.get": "queues.metrics.get",
  "signals.health_checks.list": "health_checks.list",
  "signals.telemetry.query": "telemetry.events.query",
  "signals.usage.by_day": "billing.usage.query",
  "signals.usage.by_zone": "billing.usage.query",
  "signals.cost.by_day": "billing.usage.query",
};
const nameOf = (id: string) => SAME[id] ?? id;

/** The client under the names of the manifest. */
export const signalClient = (
  client: OperationClient,
  entries: ReadonlyMap<string, ManifestEntry>,
): OperationClient => ({
  read: async (context, { params = {}, ...call }, signal) => {
    const operationId = nameOf(call.operationId);
    const entry = entries.get(operationId);
    if (!entry) throw new ConnectorError("operation_disabled", "not in the manifest");
    // What the manifest sets itself, such as `dry: true`, may be asked for but not changed.
    const fixed = entry.body?.fixed ?? {};
    const isFixed = ([name, value]: [string, unknown]) =>
      Object.hasOwn(fixed, name) && fixed[name] === value;
    const own = Object.fromEntries(Object.entries(params).filter((one) => !isFixed(one)));
    return client.read(context, { ...call, operationId, params: own }, signal);
  },
});

const TEXT = 200;
const LIST = 100;
/**
 * The same schema as the registry wants it: a choice for "or null", and an end to every text and
 * list. It never allows more than the original.
 */
export function tighten(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(tighten);
  if (typeof schema !== "object" || schema === null) return schema;
  const node = schema as Schema;
  const { type, enum: values } = node;
  if (Array.isArray(type)) {
    const kinds = type as string[];
    const own = Object.entries(node).filter(([key]) => key !== "type");
    const rest = Object.fromEntries(own);
    return {
      anyOf: kinds.map((one) => tighten(one === "null" ? { type: one } : { ...rest, type: one })),
    };
  }
  if (Array.isArray(values) && values.includes(null))
    return { anyOf: [{ enum: values.filter((value) => value !== null) }, { type: "null" }] };
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (key === "properties")
        return [
          key,
          Object.fromEntries(Object.entries(value as Schema).map(([k, v]) => [k, tighten(v)])),
        ];
      return [key, ["items", "anyOf", "oneOf"].includes(key) ? tighten(value) : value];
    }),
  );
  if (type === "string" && !("enum" in node)) out["maxLength"] ??= TEXT;
  if (type === "array") out["maxItems"] ??= LIST;
  return out;
}

/** The catalogue with the signal tools as they are. Risk, scope and approval stay as they were. */
export function withSignals(
  catalogue: readonly ToolDescriptor[],
  manifest: Pick<OperationManifest, "get">,
): ToolDescriptor[] {
  const missing = SIGNAL_TOOL_IDS.filter((id) => !catalogue.some((tool) => tool.id === id));
  if (missing.length > 0) throw new TypeError(`${missing.join()} is not in the catalogue`);
  return catalogue.map((draft): ToolDescriptor => {
    const tool = Object.hasOwn(SIGNALS, draft.id) ? SIGNALS[draft.id] : undefined;
    if (!tool) return draft;
    const operations = [...new Set(tool.operations.map(nameOf))];
    // What cannot be used is a gap in the answer. Only without any operation is a tool useless.
    const usable = operations.filter((id) => manifest.get(id)?.disabledReason === null);
    return {
      ...draft,
      version: draft.version + 1,
      inputSchema: tighten(tool.input) as Schema,
      outputSchema: tighten(tool.output) as Schema,
      transportOpIds: usable.length > 0 ? usable : operations,
    };
  });
}

/** Beginnings of a missing part, such as `logs api-dev: forbidden`. */
const PART = /^(queue|worker|logs|receipt|build log) (?=[a-z0-9-]+: )/;
/** The registry lets no sentence pass as a missing part, so these become `logs/api-dev: forbidden`. */
function named(outcome: Outcome<unknown>): Outcome<unknown> {
  const { provenance } = outcome;
  const missing = provenance.coverage.missing.map((part) =>
    asName(part.replace(PART, (_, kind: string) => `${kind.replace(" ", "_")}/`)),
  );
  const coverage = { ...provenance.coverage, missing };
  return { ...outcome, provenance: { ...provenance, coverage } };
}

/**
 * Reports and readings for each caller alone, and only while the grant they were read with is the
 * current one. The store of #91 separates projects, but two callers of a project can have
 * different grants. So nobody opens what somebody else was allowed to read.
 */
function incidentStores(revisionOf: SignalHost["grantRevision"]) {
  const stores = new Map<string, { revision: string; store: IncidentStore }>();
  return (context: Context): IncidentStore => {
    const revision = revisionOf(context);
    if (revision === null) return new IncidentStore();
    const { projectKey, environment, principalId } = context;
    const key = JSON.stringify([projectKey, environment, principalId]);
    const known = stores.get(key);
    if (known?.revision === revision) return known.store;
    const store = new IncidentStore();
    stores.set(key, { revision, store });
    return store;
  };
}

/** One adapter for each signal tool. */
export function signalAdapters(
  host: SignalHost,
  entries: ReadonlyMap<string, ManifestEntry>,
): (toolId: string) => Adapter | undefined {
  const client = signalClient(host.client, entries);
  const storeOf = incidentStores(host.grantRevision);
  return (toolId) => {
    const tool = Object.hasOwn(SIGNALS, toolId) ? SIGNALS[toolId] : undefined;
    if (!tool) return undefined;
    return async ({ context, input }, signal) => {
      // The signal tools know no signal, so each request of theirs gets the one of this call.
      const read: OperationClient["read"] = async (asker, call) => {
        if (signal.aborted) throw new ConnectorError("cancelled", "the call has ended");
        return client.read(asker, call, signal);
      };
      const ports = { ...host, client: { read }, incidents: storeOf(context) };
      return named(await tool.run(ports, context, input));
    };
  };
}
