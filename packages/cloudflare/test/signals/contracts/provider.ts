import { sealRecord, type Receipt } from "@generatedart/contracts";
import {
  ConnectorError,
  CursorSealer,
  fail,
  succeed,
  partial,
  type Context,
  type OperationCall,
  type OperationClient,
  type Outcome,
} from "@generatedart/cloudflare";
import {
  FixtureDirectory,
  fixtureContext,
  fixtureProvenance,
  fixtureRef,
  VirtualClock,
} from "@generatedart/cloudflare/core/fixtures";
import {
  GAP_REASONS,
  toIso,
  toMs,
  windowOf,
  type Signal,
  type Window,
} from "@generatedart/cloudflare/signals/contracts";

// A scripted provider for the signal lanes. Every ID, name and number is made up.

export const NOW = Date.parse("2026-01-10T12:00:00.000Z");
export const MIN = 60_000;
export const IDS = {
  account: "a".repeat(32),
  otherAccount: "b".repeat(32),
  zone: "c".repeat(32),
  otherZone: "d".repeat(32),
  script: "fixture-render-worker",
  queue: "e".repeat(32),
  version: "11111111-1111-4111-8111-111111111111",
  build: "22222222-2222-4222-8222-222222222222",
  check: "f".repeat(32),
} as const;

export const context = (fields: Partial<Context> = {}): Context =>
  fixtureContext({ deadline: toIso(NOW + 60_000), ...fields });

export function directory(): FixtureDirectory {
  const add = (
    dir: FixtureDirectory,
    kind: Parameters<typeof fixtureRef>[0] & object,
    path: string,
    id: string,
  ) => dir.add("atlas", fixtureRef(kind), path, id);
  const dir = new FixtureDirectory();
  add(dir, { kind: "account", alias: "main" }, "account_id", IDS.account);
  add(dir, { kind: "worker", alias: "render" }, "script_name", IDS.script);
  add(dir, { kind: "queue", alias: "previews" }, "queue_id", IDS.queue);
  add(dir, { kind: "zone", alias: "site", scopeAlias: "site" }, "zone_id", IDS.zone);
  add(dir, { kind: "worker_version", alias: "render-v2" }, "version_id", IDS.version);
  add(dir, { kind: "worker_build", alias: "render-build" }, "build_uuid", IDS.build);
  add(
    dir,
    { kind: "health_check", alias: "front", scopeAlias: "site" },
    "healthcheck_id",
    IDS.check,
  );
  return dir;
}

type Handler = (call: OperationCall) => unknown;

/** Answers by operation ID. A thrown `ConnectorError` becomes the outcome of that error. */
export class FixtureProvider implements OperationClient {
  readonly calls: OperationCall[] = [];
  readonly handlers: Record<string, Handler>;
  /** Virtual time that each answer takes. */
  latencyMs = 0;
  readonly clock: VirtualClock;

  constructor(clock: VirtualClock, handlers: Record<string, Handler>) {
    this.clock = clock;
    this.handlers = handlers;
  }

  read<T>(_: Context, call: OperationCall): Promise<Outcome<T>> {
    this.calls.push(call);
    this.clock.advance(this.latencyMs);
    const provenance = fixtureProvenance(
      { id: call.operationId, version: 1 },
      {
        observedAt: toIso(this.clock.now()),
        requests: 1,
        providerRequestId: `fixture-${this.calls.length}`,
      },
    );
    try {
      const handler = this.handlers[call.operationId];
      if (handler === undefined) throw new ConnectorError("operation_disabled", "not scripted");
      const data = handler(call);
      if (data instanceof Incomplete) {
        const coverage = { complete: false, items: null, pages: 1, missing: ["one node"] };
        const all = { ...provenance, coverage };
        return Promise.resolve(partial(data.data as T, all, "one node", data.cursor));
      }
      if (data instanceof Page) {
        return Promise.resolve(succeed(data.data as T, provenance, data.cursor));
      }
      return Promise.resolve(succeed(data as T, provenance));
    } catch (error) {
      return Promise.resolve(fail(error, provenance));
    }
  }
}

/** An answer that the transport marked as incomplete. */
export class Incomplete {
  readonly data: unknown;
  readonly cursor: string | null;
  constructor(data: unknown, cursor: string | null = null) {
    this.data = data;
    this.cursor = cursor;
  }
}

/** A list that goes on. */
export class Page {
  readonly data: unknown;
  readonly cursor: string;
  constructor(data: unknown, cursor: string) {
    this.data = data;
    this.cursor = cursor;
  }
}

export const raise = (code: ConstructorParameters<typeof ConnectorError>[0]) => (): never => {
  throw new ConnectorError(code, "scripted");
};

export function ports(handlers: Record<string, Handler>) {
  const clock = new VirtualClock(NOW);
  const client = new FixtureProvider(clock, handlers);
  return { clock, client, directory: directory(), cursors: new CursorSealer() };
}

const ALL_FIELDS = [
  ...["count", "sum_requests", "sum_errors", "quantiles_cpuTimeP50", "quantiles_cpuTimeP99"],
  ...["avg_lagTime", "avg_messages", "avg_concurrency", "avg_sampleInterval"],
  ...["dimensions_scriptName", "dimensions_queueId", "dimensions_actionType"],
  ...["dimensions_outcome", "dimensions_datetimeMinute", "dimensions_datetimeHour"],
  ...["datetime", "action", "source"],
];
export const settings = (change: object = {}) => ({
  enabled: true,
  availableFields: ALL_FIELDS,
  maxDuration: 86_400,
  maxPageSize: 10_000,
  notOlderThan: 2_678_400,
  ...change,
});
export const accountData = (inner: object) => ({ viewer: { accounts: [inner] } });
export const zoneData = (inner: object) => ({ viewer: { zones: [inner] } });
export const settingsData = (scope: (inner: object) => object, change?: object) =>
  scope({ settings: { dataset: settings(change) } });

/** GraphQL times have no milliseconds. */
export const seconds = (ms: number): string => toIso(ms).replace(".000Z", "Z");

/** Buckets of a call's window, as the provider would group them. */
export function bucketsOf(call: OperationCall, stepMs: number): number[] {
  const { start, end } = call.params as { start: string; end: string };
  const list: number[] = [];
  for (let at = toMs(start); at < toMs(end); at += stepMs) list.push(at);
  return list;
}

export const workerRow = (at: number, requests: number, errors: number) => ({
  sum: { requests, errors },
  quantiles: { cpuTimeP50: 200, cpuTimeP99: 900.5 },
  dimensions: { bucket: seconds(at), scriptName: IDS.script },
});
export const queueRow = (
  at: number,
  actionType: string,
  outcome: string,
  count: number,
  lagTime = 0,
) => ({
  count,
  avg: { lagTime },
  dimensions: { bucket: seconds(at), queueId: IDS.queue, actionType, outcome },
});

export const lastMinutes = (minutes: number, before = 10): Window =>
  windowOf(NOW - (before + minutes) * MIN, NOW - before * MIN);

export const sample = (fields: Fields<Signal> = {}): Signal => ({
  version: 1,
  project: "atlas",
  environment: "development",
  kind: "queue.dead_lettered",
  scopeAlias: "previews",
  windowStart: "2026-01-10T11:00:00.000Z",
  windowEnd: "2026-01-10T11:01:00.000Z",
  unit: "count",
  value: 0,
  sampling: { method: "adaptive", interval: null },
  coverage: { state: "complete", reason: null },
  observedAt: "2026-01-10T11:30:00.000Z",
  receiptRef: "rcp_fixture-1",
  origin: "provider_metric",
  evidenceClass: "synthetic",
  ...fields,
});

/** A run of adjacent one-minute signals. Null is a window that was not measured. */
export const run = (
  values: readonly (number | null)[],
  fields: Fields<Signal> = {},
  startMs = Date.parse("2026-01-10T11:00:00.000Z"),
): Signal[] =>
  values.map((value, i) =>
    sample({
      value,
      windowStart: toIso(startMs + i * MIN),
      windowEnd: toIso(startMs + (i + 1) * MIN),
      observedAt: toIso(NOW),
      coverage:
        value === null
          ? { state: "none", reason: GAP_REASONS[0] }
          : { state: "complete", reason: null },
      ...fields,
    }),
  );
export type Fields<T> = { readonly [K in keyof T]?: T[K] };

export const receipt = (fields: Partial<Omit<Receipt, "digest" | "schema">> = {}): Receipt =>
  sealRecord<"Receipt">({
    schema: "Receipt",
    schemaVersion: 1,
    id: "rcp_fixture-build",
    project: "atlas",
    classification: "private",
    policyVersion: "fixture-1",
    createdAt: "2026-01-10T11:06:00.000Z",
    provenance: {
      producer: "fixture-ci",
      method: "deterministic",
      evidenceClass: "synthetic",
      derivedFrom: [],
    },
    subject: { repositoryId: 1, repository: "example/fixture", revision: "1".repeat(40) },
    task: null,
    actor: { id: "fixture-runner", role: "runner" },
    action: "ci_job",
    outcome: "pass",
    reasonCode: null,
    attempt: 1,
    leaseEpoch: null,
    startedAt: "2026-01-10T11:00:00.000Z",
    finishedAt: "2026-01-10T11:05:00.000Z",
    patchDigest: null,
    checks: [],
    artifacts: [],
    ...fields,
  });
