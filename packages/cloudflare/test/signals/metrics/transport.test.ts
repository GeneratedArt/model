import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createManifest,
  SELECTIONS,
  UPSTREAM,
  type ManifestEntry,
} from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport } from "@generatedart/cloudflare/core/transport";
import {
  CREDENTIAL_CANARY,
  FixtureAudit,
  FixtureAuthorizer,
  FixtureBroker,
  VirtualClock,
} from "@generatedart/cloudflare/core/fixtures";
import { CursorSealer } from "@generatedart/cloudflare";
import {
  inspectBuild,
  queryLogs,
  querySecurityEvents,
  SECURITY_ENTRIES,
} from "@generatedart/cloudflare/signals/logs";
import {
  inspectServiceHealth,
  METRIC_ENTRIES,
  queryQueueMetrics,
  queryWorkerAnalytics,
} from "@generatedart/cloudflare/signals/metrics";
import { inspectBilling, inspectUsage, QueryBudget } from "@generatedart/cloudflare/signals/usage";
import { ScriptedHttp, type Answer } from "../../core/transport/provider.ts";
import {
  accountData,
  context,
  directory,
  IDS,
  lastMinutes,
  MIN,
  NOW,
  seconds,
  settingsData,
  workerRow,
  zoneData,
} from "../contracts/provider.ts";

// The signal lanes on the shared transport. Only HTTP is scripted.

const ENTRIES = [...METRIC_ENTRIES, ...SECURITY_ENTRIES];
const enabled = (entry: ManifestEntry): ManifestEntry => ({
  ...entry,
  descriptor: { ...entry.descriptor, disabledReason: null },
});

/** The reads that are off until a live check, switched on for the fixture. */
const SWITCHED_ON = SELECTIONS.map((one) => ({ ...one, disabled: null }));

function connect(entries: readonly ManifestEntry[], ...answers: Answer[]) {
  return connectWith(SELECTIONS, entries, ...answers);
}
function connectWith(
  selections: typeof SELECTIONS,
  entries: readonly ManifestEntry[],
  ...answers: Answer[]
) {
  const http = new ScriptedHttp();
  http.answers.push(...answers);
  const clock = new VirtualClock(NOW);
  const authorizer = new FixtureAuthorizer();
  authorizer.rule = () => true;
  const names = directory();
  const client = new CloudflareTransport({
    ...{ http, clock, authorizer, directory: names },
    ...{ broker: new FixtureBroker(), audit: new FixtureAudit(), random: () => 1 },
    manifest: createManifest(selections, UPSTREAM, { extra: entries }),
  });
  const cursors = new CursorSealer();
  return { http, clock, authorizer, ports: { client, clock, directory: names, cursors } };
}

const data = (value: unknown): Answer => ({ body: { data: value, errors: null } });
const window = lastMinutes(1);
const query = {
  ...{ workerAlias: "render", scopeAlias: "main", granularity: "minute", window },
  metricNames: ["worker.requests"],
};
const variables = (http: ScriptedHttp) =>
  http.requests.map(
    ({ body }) => (JSON.parse(String(body)) as { variables: Record<string, unknown> }).variables,
  );

void test("a metric query runs through the transport with IDs from the grant", async () => {
  const { http, clock, ports } = connect(
    ENTRIES.map(enabled),
    data(settingsData(accountData)),
    data(accountData({ rows: [workerRow(NOW - 11 * MIN, 7, 0)] })),
  );
  const outcome = await clock.drive(queryWorkerAnalytics(ports, context(), query));
  assert.equal(outcome.status, "ok", outcome.error?.reason);
  assert.equal(outcome.data.signals[0]?.value, 7);
  assert.deepEqual(variables(http), [
    { accountTag: IDS.account },
    {
      ...{ start: window.start, end: window.end, limit: 1000 },
      ...{ accountTag: IDS.account, scriptName: IDS.script },
    },
  ]);
  assert.ok(!JSON.stringify(outcome).includes(CREDENTIAL_CANARY));
});

void test("every query names the thing that it is about", () => {
  // A grant refuses a call about one thing when the request does not name it.
  const variable = {
    account: "accountTag",
    zone: "zoneTag",
    worker: "scriptName",
    queue: "queueId",
  };
  for (const { descriptor, document } of ENTRIES) {
    const { id, scope, targetKind } = descriptor;
    const kind = (targetKind ?? scope) as keyof typeof variable;
    assert.ok(document?.includes(`$${variable[kind]}:`), id);
    // The other way round, a query that names one thing is not about the whole account.
    const isNarrow = /\$(?:scriptName|queueId):/.test(document ?? "");
    assert.equal(isNarrow, kind === "worker" || kind === "queue", id);
  }
});

void test("the settings are asked of the account and the rows of the Worker", async () => {
  const { authorizer, clock, ports } = connect(
    ENTRIES.map(enabled),
    data(settingsData(accountData)),
    data(accountData({ rows: [workerRow(NOW - 11 * MIN, 7, 0)] })),
  );
  const asked = new Set<string>();
  authorizer.rule = ({ target }) => {
    asked.add([target?.scopeAlias, target?.kind, target?.alias].join("/"));
    return true;
  };
  await clock.drive(queryWorkerAnalytics(ports, context(), query));
  assert.deepEqual([...asked], ["main/account/main", "main/worker/render"]);
  // Without the account, nothing is known and nothing else is sent.
  const without = connect(ENTRIES.map(enabled));
  without.authorizer.rule = ({ target }) => target?.kind !== "account";
  const outcome = await without.clock.drive(queryWorkerAnalytics(without.ports, context(), query));
  assert.deepEqual([outcome.status, without.http.requests.length], ["denied", 0]);
});

void test("a security query is limited to the granted zone", async () => {
  const row = { datetime: seconds(NOW - 11 * MIN), action: "block", source: "waf" };
  const { http, clock, ports } = connect(
    ENTRIES.map(enabled),
    data(settingsData(zoneData)),
    data(zoneData({ rows: [row] })),
  );
  const outcome = await clock.drive(
    querySecurityEvents(ports, context(), {
      ...{ zoneAlias: "site", scopeAlias: "site", window, eventKinds: ["block"], limit: 5 },
    }),
  );
  assert.equal(outcome.data?.events.length, 1, outcome.error?.reason);
  assert.deepEqual(
    variables(http).map((one) => one["zoneTag"]),
    [IDS.zone, IDS.zone],
  );
});

void test("as published, every query is disabled and sends nothing", async () => {
  const { http, clock, ports } = connect(ENTRIES);
  const outcome = await clock.drive(queryWorkerAnalytics(ports, context(), query));
  assert.deepEqual([outcome.error?.code, http.requests.length], ["operation_disabled", 0]);
});

void test("policy refuses before HTTP, and a partial answer is not used", async () => {
  const refusing = connect(ENTRIES.map(enabled));
  refusing.authorizer.rule = () => false;
  const denied = await refusing.clock.drive(queryWorkerAnalytics(refusing.ports, context(), query));
  assert.deepEqual([denied.status, refusing.http.requests.length], ["denied", 0]);
  const rows = [workerRow(NOW - 11 * MIN, 7, 0)];
  const errors = [{ message: CREDENTIAL_CANARY }];
  const broken = connect(ENTRIES.map(enabled), data(settingsData(accountData)), {
    body: { data: accountData({ rows }), errors },
  });
  const outcome = await broken.clock.drive(queryWorkerAnalytics(broken.ports, context(), query));
  assert.equal(outcome.data, null);
  assert.ok(!JSON.stringify(outcome).includes(CREDENTIAL_CANARY));
});

void test("each query takes only a window and a limit from its caller", () => {
  const ids = new Set(["accountTag", "zoneTag", "queueId", "scriptName"]);
  for (const { descriptor, query: schema, document } of ENTRIES) {
    const text = document ?? "";
    const names = Object.keys((schema as { properties: object }).properties);
    const isSettings = descriptor.id.endsWith(".settings");
    assert.deepEqual(names, isSettings ? [] : ["start", "end", "limit"], descriptor.id);
    assert.ok(text.includes(descriptor.scope === "zone" ? "$zoneTag:" : "$accountTag:"));
    // Whatever else the text declares has to be an ID that the transport fills in.
    const declared = [...text.matchAll(/\$(\w+):/g)].map((match) => match[1] ?? "");
    assert.ok(declared.every((name) => names.includes(name) || ids.has(name)));
  }
});

const rest = (result: unknown, info: object = {}): Answer => ({
  body: { success: true, errors: [], messages: [], result, ...info },
});

void test("logs are asked for one Worker, page by page, and leave nothing behind", async () => {
  const line = (id: string, scriptName: string = IDS.script) => ({
    timestamp: NOW - 11 * MIN,
    $metadata: { id, level: "error", message: "stored", service: scriptName },
    $workers: { scriptName, outcome: "ok" },
  });
  const page = (...events: object[]) => rest({ events: { events } });
  const { http, clock, ports } = connectWith(
    SWITCHED_ON,
    [],
    page(line("one"), line("two")),
    page(line("three", "somebody-else")),
  );
  const logs = {
    ...{ resourceAlias: "render", scopeAlias: "main", window, level: "error", limit: 2 },
  };
  const first = await clock.drive(queryLogs(ports, context(), { ...logs, cursor: null }));
  assert.equal(first.data?.records.length, 2, first.error?.reason);
  const cursor = first.nextCursor;
  const second = await clock.drive(queryLogs(ports, context(), { ...logs, cursor }));
  assert.deepEqual([second.data?.records.length, second.data?.withheld], [0, 1]);
  const bodies = http.requests.map(
    ({ body }) => JSON.parse(String(body)) as Record<string, unknown>,
  );
  assert.deepEqual(
    bodies.map((body) => [body["dry"], body["offset"]]),
    [
      [true, undefined],
      [true, "two"],
    ],
  );
  const text = JSON.stringify(bodies[0]);
  assert.ok(text.includes(IDS.script) && text.includes('"$metadata.level"'));
  // As published, the operation is off.
  const off = connect([]);
  const refused = await off.clock.drive(queryLogs(off.ports, context(), { ...logs, cursor: null }));
  assert.deepEqual([refused.error?.code, off.http.requests.length], ["operation_disabled", 0]);
});

void test("the present state of a queue and the health checks of a zone are REST reads", async () => {
  const queue = connect([], rest({ backlog_count: 4, oldest_message_timestamp_ms: NOW - MIN }));
  const now = await queue.clock.drive(
    queryQueueMetrics(queue.ports, context(), {
      ...{ queueAlias: "previews", scopeAlias: "main", granularity: "minute", window },
      metricNames: ["queue.backlog_now", "queue.oldest_message_age"],
    }),
  );
  assert.deepEqual(
    now.data?.signals.map((s) => s.value),
    [4, MIN],
  );
  assert.ok(queue.http.requests[0]?.url.endsWith(`/queues/${IDS.queue}/metrics`));

  const check = { id: IDS.check, status: "unhealthy", address: "origin.example.test" };
  const zone = connect(
    [],
    rest([check], { result_info: { page: 1, per_page: 50, total_count: 1, total_pages: 1 } }),
  );
  const health = await zone.clock.drive(
    inspectServiceHealth(zone.ports, context(), {
      ...{ resourceKind: "zone", resourceAlias: "site", scopeAlias: "site" },
      window: { start: "2026-01-10T10:00:00.000Z", end: "2026-01-10T11:00:00.000Z" },
    }),
  );
  assert.deepEqual(health.data?.problems, ["health.checks_unhealthy"], health.error?.reason);
  assert.ok(zone.http.requests[0]?.url.includes(`/zones/${IDS.zone}/healthchecks?`));
});

void test("a build and its long log are read through the shared operations", async () => {
  const record = {
    ...{ build_uuid: IDS.build, status: "stopped", build_outcome: "fail" },
    ...{ created_on: "2026-01-10T11:00:00Z", running_on: null, stopped_on: "2026-01-10T11:02:00Z" },
    build_trigger_metadata: { commit_hash: "3".repeat(40) },
  };
  const lines = Array.from({ length: 6000 }, (_, i) => [i, i === 5500 ? "Out of memory" : "ok"]);
  const { http, clock, ports } = connectWith(
    SWITCHED_ON,
    [],
    rest(record),
    rest({ lines: lines.slice(0, 5000), cursor: "c1", truncated: false }),
    rest({ lines: lines.slice(5000), truncated: true }),
  );
  const query = { buildAlias: "render-build", scopeAlias: "main" };
  const outcome = await clock.drive(inspectBuild(ports, context(), query));
  assert.equal(http.requests.length, 3);
  // The provider cut the end, so the log counts and is not complete.
  assert.deepEqual([outcome.data?.log.lines, outcome.data?.log.gap], [6000, "truncated"]);
  assert.equal(outcome.data?.log.findings[0]?.firstLine, 5501);
  const off = connect([]);
  const refused = await off.clock.drive(inspectBuild(off.ports, context(), query));
  assert.deepEqual([refused.error?.code, off.http.requests.length], ["operation_disabled", 0]);
});

void test("usage and cost are one shared operation with a filter in the body", async () => {
  const day = (n: number) => `2026-01-0${n}T00:00:00Z`;
  const row = {
    ...{ ChargePeriodStart: day(5), ChargePeriodEnd: day(6) },
    ...{ x_BillableMetricId: "workers_requests", ConsumedUnit: "Requests", ConsumedQuantity: 3 },
    ...{ BilledCost: 0.5, BillingCurrency: "USD" },
  };
  const { http, clock, ports } = connectWith(SWITCHED_ON, [], rest([row]), rest([row]));
  const all = { ...ports, budget: new QueryBudget(5, 60_000), ownsAccount: () => true };
  const query = {
    scopeAlias: "main",
    window: { start: "2026-01-05T00:00:00.000Z", end: "2026-01-06T00:00:00.000Z" },
  };
  const usage = await clock.drive(
    inspectUsage(all, context(), { ...query, metricKeys: ["workers_requests"] }),
  );
  assert.equal(usage.data?.lines[0]?.quantity, 3, usage.error?.reason);
  const cost = await clock.drive(inspectBilling(all, context(), query));
  assert.equal(cost.data?.totals[0]?.amountNano, 500_000_000, cost.error?.reason);
  const bodies = http.requests.map(({ body }) => JSON.parse(String(body)) as { Metric: string });
  assert.deepEqual(
    bodies.map(({ Metric }) => Metric),
    ["usage", "cost"],
  );
});
