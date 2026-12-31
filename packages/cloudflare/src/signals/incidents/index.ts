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
  isMeasured,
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
import { MAX_POINTS, queryQueueMetrics, queryWorkerAnalytics } from "../metrics/index.ts";
import { History, reachOf } from "./history.ts";
import { DEFAULT_RULES, detect, type Detected, type DetectionRule } from "./detect.ts";
import {
  buildReport,
  DEFAULT_CORRELATION,
  draftIssue,
  type IncidentReport,
  type IssueDraft,
} from "./report.ts";

export * from "./detect.ts";
export { History, type Read, type View } from "./history.ts";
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

export interface IncidentPackets {
  readonly packets: readonly IncidentPacket[];
  /** Incidents that were reported and did not fit. `inspectIncident` shows them. */
  readonly leftOut: readonly Sha256[];
}
export interface StoredIncident {
  readonly detected: Detected;
  readonly packet: IncidentPacket;
  /** What the report could not see, and when it was made. */
  readonly gaps: readonly string[];
  readonly observedAt: string;
}

/**
 * Readings and reports of this process, kept apart by principal, project and environment.
 * Readings are kept by scope too, because an alias can name another resource there.
 */
export class IncidentStore {
  readonly #reports = new Map<string, StoredIncident>();
  readonly #histories = new Map<string, History>();
  /** An earlier start of the same incident was found, so its reference changed. */
  readonly #renamed = new Map<string, Sha256>();

  #key({ projectKey, environment, principalId }: Context, ref: string): string {
    return `${projectKey}/${environment}/${encodeURIComponent(principalId)}/${ref}`;
  }

  history(context: Context, scopeAlias: string): History {
    const key = this.#key(context, scopeAlias);
    const known = this.#histories.get(key) ?? new History();
    this.#histories.set(key, known);
    return known;
  }

  save(context: Context, stored: StoredIncident): void {
    const { incident } = stored.detected;
    const reach = reachOf(stored.detected);
    const prefix = this.#key(context, "");
    for (const [key, { detected }] of this.#reports) {
      const { incident: old } = detected;
      const isPart =
        key.startsWith(prefix) &&
        old.scopeAlias === incident.scopeAlias &&
        old.condition === incident.condition &&
        old.affectedAliases.join() === incident.affectedAliases.join() &&
        old.firstSeen > incident.firstSeen &&
        old.firstSeen < reach;
      if (!isPart) continue;
      this.#reports.delete(key);
      this.#renamed.set(key, incident.fingerprint);
    }
    this.#reports.set(this.#key(context, incident.fingerprint), stored);
  }

  /** An incident of another project looks the same as one that does not exist. */
  find(context: Context, ref: Sha256): StoredIncident | null {
    let key = this.#key(context, ref);
    // Each step goes to an earlier start, so this ends.
    for (let next = this.#renamed.get(key); next !== undefined; next = this.#renamed.get(key)) {
      key = this.#key(context, next);
    }
    return this.#reports.get(key) ?? null;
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
    // Few metrics at a time stay below the most points of one reading.
    for (const names of [metricNames.slice(0, 3), metricNames.slice(3)]) {
      const outcome = await queryQueueMetrics(
        ports,
        context,
        { ...query, queueAlias, metricNames: names },
        MAX_POINTS,
      );
      add(`queue ${queueAlias}`, outcome);
    }
  }
  for (const workerAlias of system.workers) {
    const outcome = await queryWorkerAnalytics(
      ports,
      context,
      { ...query, workerAlias, metricNames: ["worker.requests", "worker.errors"] },
      MAX_POINTS,
    );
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
  leftOut: { type: "array", items: DIGEST_SCHEMA, maxItems: 20 },
});
export const PACKETS_OUTCOME_SCHEMA = outcomeSchema(PACKETS_SCHEMA);
const MAX_PACKETS = 20;
/** Leaves room for the envelope below the 256 KiB that a tool may answer with. */
const MAX_PACKET_BYTES = 200 * 1024;

/**
 * Reads a system, finds incidents, and writes a report and an issue draft for each. It posts
 * nothing and changes nothing. No incident in the list means that no rule matched, which is
 * not the same as a healthy system when `coverage` is incomplete.
 */
export const createIncidentReport = (
  ports: IncidentPorts,
  context: unknown,
  args: unknown,
): Promise<Outcome<IncidentPackets>> =>
  runTool(
    ports,
    context,
    { operationId: "signals.create_incident_report", maxCalls: 0, check: checkReportQuery },
    args,
    async (reader, { scopeAlias, window: wanted }) => {
      const window = parseWindow(wanted, { maxMs: 6 * HOUR, alignMs: 60_000 });
      const system = ports.system(reader.context, scopeAlias);
      if (system === null) throw new ConnectorError("policy_denied", "no system in this scope");
      const read = await collect(ports, reader, scopeAlias, system, window);
      const history = ports.incidents.history(reader.context, scopeAlias);
      history.add({ window, ...read });
      const { queues, workers, receipts } = system;
      const aliases = new Set([...queues, ...workers, ...receipts.map(({ alias }) => alias)]);
      const all = detect(
        ...([scopeAlias, history.signals(aliases), reader.now] as const),
        ports.rules ?? DEFAULT_RULES,
      ).map((detected) => history.link(detected));
      const asked = all.filter(
        (one) => one.incident.firstSeen < window.end && (!one.ended || reachOf(one) > window.start),
      );
      const gaps = new Set([...read.unread, ...signalGaps(read.signals)]);
      if (asked.length > MAX_PACKETS) gaps.add("older incidents: left out");
      const observedAt = toIso(reader.now);
      const packets = asked.slice(-MAX_PACKETS).map((detected): IncidentPacket => {
        const view = history.view(detected, aliases);
        const report = buildReport({
          ...{ detected, all, ...view },
          correlation: ports.correlation ?? DEFAULT_CORRELATION,
        });
        const packet = { report, draft: draftIssue(report) };
        ports.incidents.save(reader.context, { detected, packet, gaps: view.gaps, observedAt });
        for (const gap of view.gaps) gaps.add(gap);
        return packet;
      });
      history.trim(window, all);
      // The newest that fit. The others are stored too, so each can be inspected.
      let room = MAX_PACKET_BYTES;
      const cut = packets.findLastIndex((packet) => {
        room -= Buffer.byteLength(JSON.stringify(packet));
        return room < 0;
      });
      const leftOut = packets.splice(0, cut + 1).map(({ report }) => report.incident.fingerprint);
      if (leftOut.length > 0) gaps.add("older incidents: left out");
      return reader.finish(
        { packets, leftOut },
        { gaps: [...gaps], items: packets.length, measured: isMeasured(read.signals) },
      );
    },
  );

/** One incident recorded for the caller while their system scope remains granted. */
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
      if (
        stored === null ||
        ports.system(reader.context, stored.detected.incident.scopeAlias) === null
      )
        throw new ConnectorError("not_found", "no such incident");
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
