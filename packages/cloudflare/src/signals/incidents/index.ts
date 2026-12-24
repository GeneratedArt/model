import type { Sha256 } from "@generatedart/contracts";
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
  CHANGE_SCHEMA,
  DIGEST_SCHEMA,
  fromReceipt,
  HOUR,
  INCIDENT_SCHEMA,
  parseWindow,
  reconcile,
  runTool,
  signalGaps,
  splitWindow,
  toIso,
  WINDOW_SCHEMA,
  type Change,
  type CorrelationRules,
  type Reader,
  type ReceiptScope,
  type Signal,
  type Window,
} from "../contracts/index.ts";
import { getWorkerLogs, perMinute, type LogPorts } from "../logs/index.ts";
import { queryQueueMetrics, queryWorkerAnalytics } from "../metrics/index.ts";
import { DEFAULT_RULES, detect, type Detected, type DetectionRule } from "./detect.ts";
import {
  buildReport,
  DEFAULT_CORRELATION,
  draftIssue,
  type IncidentReport,
  type IssueDraft,
} from "./report.ts";

export * from "./detect.ts";
export { CANDIDATES } from "./hypotheses.ts";
export * from "./report.ts";

/** The parts of one system, listed by the host. */
export interface SystemMap {
  readonly workers: readonly string[];
  readonly queues: readonly string[];
  /** CI and deployment receipts, with the host's name for each job. */
  readonly receipts: readonly {
    readonly receipt: unknown;
    readonly alias: string;
    readonly kind: ReceiptScope["kind"];
  }[];
}

export interface IncidentPorts extends LogPorts {
  readonly incidents: IncidentStore;
  /** Null when the caller's project has no system in this scope. */
  system(context: Context, scopeAlias: string): SystemMap | null;
  readonly rules?: readonly DetectionRule[];
  readonly correlation?: CorrelationRules;
}

export interface IncidentPacket {
  readonly report: IncidentReport;
  readonly draft: IssueDraft;
}

export interface StoredIncident {
  readonly detected: Detected;
  readonly packet: IncidentPacket;
  /** What the report could not see, and when it was made. */
  readonly gaps: readonly string[];
  readonly observedAt: string;
}

/** Reports of this process, kept apart by project and environment. */
export class IncidentStore {
  readonly #reports = new Map<string, StoredIncident>();

  #key({ projectKey, environment }: Context, ref: string): string {
    return `${projectKey}/${environment}/${ref}`;
  }

  save(context: Context, stored: StoredIncident): void {
    this.#reports.set(this.#key(context, stored.detected.incident.fingerprint), stored);
  }

  /** What this project already knows, for the next detection. */
  known(context: Context): Detected[] {
    const prefix = this.#key(context, "");
    return [...this.#reports]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, { detected }]) => detected);
  }

  /** An incident of another project looks the same as one that does not exist. */
  find(context: Context, ref: Sha256): StoredIncident | null {
    return this.#reports.get(this.#key(context, ref)) ?? null;
  }
}

export interface Collected {
  readonly signals: readonly Signal[];
  readonly changes: readonly Change[];
  readonly unread: readonly string[];
}

/**
 * Reads every part of a system through the other signal tools. A part that cannot be read is
 * listed, and the rest is still used.
 */
export async function collect(
  ports: LogPorts,
  reader: Reader,
  scopeAlias: string,
  system: SystemMap,
  window: Window,
): Promise<Collected> {
  const { context } = reader;
  const signals: Signal[] = [];
  const changes: Change[] = [];
  const unread: string[] = [];
  if (system.queues.length + system.workers.length + system.receipts.length === 0) {
    unread.push("system: nothing is listed");
  }
  const add = <T extends { readonly signals: readonly Signal[] }>(
    source: string,
    outcome: Outcome<T>,
    read: (data: T) => readonly Signal[] = (data) => data.signals,
  ) => {
    reader.absorb(outcome);
    const { data } = outcome;
    if (data === null) unread.push(`${source}: ${outcome.error?.code ?? "unknown"}`);
    else signals.push(...read(data));
  };
  const query = { scopeAlias, window, granularity: "minute" } as const;
  for (const queueAlias of system.queues) {
    const metricNames = [
      ...["queue.written", "queue.consumed", "queue.dead_lettered", "queue.delivery_failed"],
      ...["queue.lag", "queue.backlog"],
    ];
    // Few metrics at a time keep an answer within the size limit.
    for (const names of [metricNames.slice(0, 3), metricNames.slice(3)]) {
      const outcome = await queryQueueMetrics(ports, context, {
        ...{ ...query, queueAlias, metricNames: names },
      });
      add(`queue ${queueAlias}`, outcome);
    }
  }
  for (const workerAlias of system.workers) {
    const outcome = await queryWorkerAnalytics(ports, context, {
      ...{ ...query, workerAlias, metricNames: ["worker.requests", "worker.errors"] },
    });
    add(`worker ${workerAlias}`, outcome);
    for (const hour of splitWindow(window, HOUR)) {
      const logs = await getWorkerLogs(ports, context, {
        ...{ resourceAlias: workerAlias, scopeAlias, window: hour, level: null },
      });
      add(`logs ${workerAlias}`, logs, perMinute);
    }
  }
  for (const { receipt, alias, kind } of system.receipts) {
    try {
      const { projectKey: project, environment } = context;
      const read = fromReceipt(receipt, { project, environment, alias, kind });
      changes.push(read.change);
      if (kind === "build") signals.push(read.signal);
      if (kind === "build" && read.change.log !== "available") {
        unread.push(`build log ${alias}: unavailable`);
      }
    } catch (error) {
      if (!(error instanceof ConnectorError)) throw error;
      unread.push(`receipt ${alias}: ${error.code}`);
    }
  }
  return { signals: reconcile(signals), changes, unread: [...new Set(unread)] };
}

export const REPORT_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["scopeAlias", "window"],
  properties: { scopeAlias: ALIAS_SCHEMA, window: WINDOW_SCHEMA },
} satisfies Schema;
const checkReportQuery = compileSchema<{ scopeAlias: string; window: Window }>(REPORT_QUERY_SCHEMA);
export const INCIDENT_QUERY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["incidentRef"],
  properties: { incidentRef: DIGEST_SCHEMA },
} satisfies Schema;
const checkIncidentQuery = compileSchema<{ incidentRef: Sha256 }>(INCIDENT_QUERY_SCHEMA);

const line = { type: "string", maxLength: 400 } as const;
const lines = { type: "array", items: line, maxItems: 200 } as const;
const object = (properties: Record<string, object>): Schema => ({
  ...{ type: "object", additionalProperties: false, required: Object.keys(properties), properties },
});
export const PACKET_SCHEMA = object({
  report: object({
    version: { const: 1 },
    incident: INCIDENT_SCHEMA,
    timeline: {
      type: "array",
      maxItems: 60,
      items: object({ at: line, event: line, ref: line }),
    },
    related: {
      type: "array",
      maxItems: 200,
      items: object({
        change: CHANGE_SCHEMA,
        relation: { enum: ["before", "order_unknown", "after"] },
        deltaMs: { type: "integer" },
      }),
    },
    concurrent: { type: "array", items: DIGEST_SCHEMA, maxItems: 200 },
    missing: lines,
    diagnostics: lines,
    proposals: {
      type: "array",
      maxItems: 50,
      items: object({ hypothesis: line, fix: line, verify: line }),
    },
    rollback: line,
    digest: DIGEST_SCHEMA,
  }),
  draft: object({
    title: line,
    body: { type: "string", maxLength: 60_000 },
    labels: lines,
    posted: { const: false },
    visibility: { const: "private" },
  }),
});
export const PACKET_OUTCOME_SCHEMA = outcomeSchema(PACKET_SCHEMA);
export const PACKETS_SCHEMA = object({
  packets: { type: "array", items: PACKET_SCHEMA, maxItems: 20 },
});
export const PACKETS_OUTCOME_SCHEMA = outcomeSchema(PACKETS_SCHEMA);
const MAX_PACKETS = 20;

/**
 * Reads a system, finds incidents, and writes a report and an issue draft for each. It posts
 * nothing and changes nothing. No incident in the list means that no rule matched, which is
 * not the same as a healthy system when `coverage` is incomplete.
 */
export const createIncidentReport = (
  ports: IncidentPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<{ readonly packets: readonly IncidentPacket[] }>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.create_incident_report", maxCalls: 0, check: checkReportQuery },
    args,
    async (reader, { scopeAlias, window: asked }) => {
      const window = parseWindow(asked, { maxMs: 6 * HOUR, alignMs: 60_000 });
      const system = ports.system(reader.context, scopeAlias);
      if (system === null) throw new ConnectorError("policy_denied", "no system in this scope");
      const { signals, changes, unread } = await collect(ports, reader, scopeAlias, system, window);
      const all = detect(
        signals,
        reader.now,
        ports.rules ?? DEFAULT_RULES,
        ports.incidents.known(reader.context),
      );
      const newest = all.slice(-MAX_PACKETS);
      const packets = newest.map((detected): IncidentPacket => {
        const report = buildReport({
          ...{ detected, all, signals, changes, unread },
          correlation: ports.correlation ?? DEFAULT_CORRELATION,
        });
        return { report, draft: draftIssue(report) };
      });
      const gaps = new Set([...unread, ...signalGaps(signals)]);
      if (all.length > packets.length) gaps.add("older incidents: left out");
      const observedAt = toIso(reader.now);
      newest.forEach((detected, i) => {
        const packet = packets[i] as IncidentPacket;
        ports.incidents.save(reader.context, { detected, packet, gaps: [...gaps], observedAt });
      });
      return reader.finish(
        { packets },
        { gaps: [...gaps], items: packets.length, measured: signals.some((s) => s.value !== null) },
      );
    },
  );

/** One incident that this project reported before. */
export const inspectIncident = (
  ports: IncidentPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<IncidentPacket>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.inspect_incident", maxCalls: 0, check: checkIncidentQuery },
    args,
    (reader, { incidentRef }) => {
      const stored = ports.incidents.find(reader.context, incidentRef);
      if (stored === null) throw new ConnectorError("not_found", "no such incident");
      const { packet, gaps, observedAt } = stored;
      const { evidenceClass } = packet.report.incident;
      // Nothing was read again, so the answer is as old and as incomplete as the report.
      return Promise.resolve(
        reader.finish(packet, {
          ...{ gaps, items: 1, measured: true },
          from: { observedAt, evidenceClass },
        }),
      );
    },
  );
