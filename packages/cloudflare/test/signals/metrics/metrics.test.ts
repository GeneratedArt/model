import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compileSchema,
  parseOutcome,
  type OperationCall,
  type Outcome,
} from "@generatedart/cloudflare";
import {
  GAP_REASONS,
  METRIC_KINDS,
  METRICS,
  ORIGINS,
  parseSignal,
  total,
  windowOf,
  type Signal,
} from "@generatedart/cloudflare/signals/contracts";
import {
  GRAPHQL_QUERIES,
  inspectServiceHealth,
  MAX_ANSWER_POINTS,
  METRIC_OPERATIONS,
  queryQueueMetrics,
  queryWorkerAnalytics,
  SERVICE_HEALTH_OUTCOME_SCHEMA,
  SIGNAL_LIST_OUTCOME_SCHEMA,
  type SignalList,
} from "@generatedart/cloudflare/signals/metrics";
import {
  accountData,
  bucketsOf,
  context,
  IDS,
  Incomplete,
  lastMinutes,
  MIN,
  NOW,
  ports,
  queueRow,
  raise,
  seconds,
  settingsData,
  workerRow,
  zoneData,
} from "../contracts/provider.ts";

const HOUR = 60 * MIN;
const checkList = compileSchema<Outcome<SignalList>>(
  SIGNAL_LIST_OUTCOME_SCHEMA,
  "malformed_response",
);
/** Also proves that the outcome fits its published schema. */
const signalsOf = (outcome: Outcome<SignalList>): readonly Signal[] => {
  parseOutcome(JSON.parse(JSON.stringify(outcome)), checkList);
  assert.ok(outcome.data, outcome.error?.reason);
  return outcome.data.signals;
};
const reasons = (signals: readonly Signal[]) => signals.map((s) => s.coverage.reason);
const values = (signals: readonly Signal[]) => signals.map((s) => s.value);

const workerSettings = "signals.worker_invocations.settings";
const byMinute = "signals.worker_invocations.by_minute";
const byHour = "signals.worker_invocations.by_hour";
const workerQuery = (fields: object = {}) => ({
  workerAlias: "render",
  scopeAlias: "main",
  metricNames: ["worker.requests"],
  window: lastMinutes(3),
  granularity: "minute",
  ...fields,
});
const workerPorts = (rows: (call: OperationCall) => unknown[], change?: object) =>
  ports({
    [workerSettings]: () => settingsData(accountData, change),
    [byMinute]: (call) => accountData({ rows: rows(call) }),
    [byHour]: (call) => accountData({ rows: rows(call) }),
  });
const everyMinute = (call: OperationCall) => bucketsOf(call, MIN).map((at) => workerRow(at, 10, 1));

void test("a Worker query sends fixed text variables and returns one signal per bucket", async () => {
  const p = workerPorts(everyMinute);
  const metricNames = ["worker.requests", "worker.errors", "worker.cpu_p99"];
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery({ metricNames }));
  const signals = signalsOf(outcome);
  assert.equal(outcome.status, "ok");
  assert.equal(signals.length, 9);
  assert.deepEqual(values(signals.slice(0, 3)), [900.5, 1, 10]);
  assert.equal(outcome.provenance.requests, 2);
  assert.deepEqual(p.client.calls[1]?.params, {
    start: lastMinutes(3).start,
    end: lastMinutes(3).end,
    limit: 1000,
  });
  // The transport fills in IDs from the grant and refuses a query that tries to.
  assert.equal(p.client.calls[0]?.params, undefined);
  assert.equal(p.client.calls[1].target.alias, "render");
  // Provider IDs stay inside.
  assert.ok(!JSON.stringify(outcome).includes(IDS.account));
  assert.ok(!JSON.stringify(outcome).includes(IDS.script));
});

void test("a bucket without a row is missing and a row with zero is zero", async () => {
  const p = workerPorts((call) =>
    bucketsOf(call, MIN)
      .slice(0, 2)
      .map((at, i) => workerRow(at, i * 5, 0)),
  );
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.equal(outcome.status, "partial");
  assert.deepEqual(values(signalsOf(outcome)), [0, 5, null]);
  assert.deepEqual(reasons(signalsOf(outcome)), [null, null, "no_rows"]);
  assert.deepEqual(outcome.provenance.coverage.missing, ["worker.requests: no_rows"]);
});

void test("a refused question sends nothing", async () => {
  for (const [fields, code] of [
    [{ metricNames: [] }, "invalid_request"],
    [{ metricNames: ["worker.secrets"] }, "invalid_request"],
    [{ query: "{ viewer { accounts { settings } } }" }, "invalid_request"],
    [{ accountTag: IDS.otherAccount }, "invalid_request"],
    [{ workerAlias: "render(" }, "invalid_request"],
    [{ granularity: "second" }, "invalid_request"],
    [{ window: windowOf(NOW - 7 * HOUR, NOW) }, "invalid_request"],
    [{ window: windowOf(NOW - 90_000, NOW) }, "invalid_request"],
    [{ window: windowOf(NOW, NOW + 2 * MIN) }, "invalid_request"],
    [
      {
        window: windowOf(NOW - 6 * HOUR, NOW),
        metricNames: [
          ...[
            "worker.requests",
            "worker.errors",
            "worker.cpu_p50",
            "worker.cpu_p99",
            "worker.http_5xx",
          ],
        ],
      },
      "invalid_request",
    ],
    [{ workerAlias: "unknown" }, "policy_denied"],
    [{ scopeAlias: "other" }, "policy_denied"],
  ] as const) {
    const p = workerPorts(everyMinute);
    const outcome = await queryWorkerAnalytics(p, context(), workerQuery(fields));
    assert.equal(outcome.error?.code, code, JSON.stringify(fields));
    assert.equal(p.client.calls.length, 0);
  }
  for (const other of [{ projectKey: "borealis" }, { environment: "production" as const }]) {
    const p = workerPorts(everyMinute);
    const outcome = await queryWorkerAnalytics(p, context(other), workerQuery());
    assert.deepEqual([outcome.status, p.client.calls.length], ["denied", 0]);
  }
  const p = workerPorts(everyMinute);
  await assert.rejects(() => queryWorkerAnalytics(p, { ...context() }, workerQuery()), /host/);
  assert.equal(p.client.calls.length, 0);
});

void test("the settings decide whether and how a dataset is read", async () => {
  for (const [change, reason] of [
    [{ enabled: false }, "not_entitled"],
    [{ availableFields: ["sum_requests"] }, "schema_drift"],
    [{ maxDuration: 30 }, "unsupported"],
    [{ maxPageSize: 0 }, "unsupported"],
    [{ notOlderThan: 60 }, "retention"],
  ] as const) {
    const p = workerPorts(everyMinute, change);
    const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
    assert.deepEqual(reasons(signalsOf(outcome)), [reason, reason, reason]);
    assert.deepEqual(values(signalsOf(outcome)), [null, null, null]);
    assert.equal(p.client.calls.length, 1, reason);
  }
});

void test("data past retention is a gap and the rest is still read", async () => {
  // The window starts 13 minutes ago, and 12.5 minutes are kept.
  const p = workerPorts(everyMinute, { notOlderThan: 750 });
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.deepEqual(reasons(signalsOf(outcome)), ["retention", null, null]);
  assert.equal((p.client.calls[1]?.params as { start: string }).start, lastMinutes(2).start);
});

void test("a long window is split into the same parts each time, within the call budget", async () => {
  const query = workerQuery({ window: lastMinutes(120) });
  const starts = async (change: object) => {
    const p = workerPorts(everyMinute, change);
    const outcome = await queryWorkerAnalytics(p, context(), query);
    const parts = p.client.calls.slice(1).map((c) => (c.params as { start: string }).start);
    return { outcome, parts };
  };
  const first = await starts({ maxDuration: 1800 });
  assert.equal(first.parts.length, 4);
  assert.equal(first.outcome.status, "ok");
  assert.deepEqual((await starts({ maxDuration: 1800 })).parts, first.parts);
  assert.equal(new Set(signalsOf(first.outcome).map((s) => s.windowStart)).size, 120);
  // Pages of ten would need twelve reads, and one call went to the settings.
  const small = await starts({ maxPageSize: 10 });
  assert.equal(small.parts.length, 11);
  // A full page may have been cut off, so nothing in it is complete.
  const seen = signalsOf(small.outcome);
  assert.equal(seen.filter((s) => s.coverage.reason === "truncated").length, 110);
  assert.equal(seen.filter((s) => s.coverage.reason === "budget_exhausted").length, 10);
});

void test("after a failed part the finished parts stay and the rest says why", async () => {
  let part = 0;
  const p = workerPorts((call) => (++part === 2 ? raise("rate_limited")() : everyMinute(call)), {
    maxDuration: 60,
  });
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.deepEqual(reasons(signalsOf(outcome)), [null, "rate_limited", "rate_limited"]);
  assert.equal(p.client.calls.length, 3);
});

void test("each kind of failure is its own answer", async () => {
  for (const [code, status] of [
    ["unauthorized", "denied"],
    ["forbidden", "denied"],
    ["not_found", "failed"],
    ["conflict", "failed"],
    ["rate_limited", "unavailable"],
    ["provider_unavailable", "unavailable"],
    ["not_entitled", "unavailable"],
    ["operation_disabled", "unavailable"],
    ["response_too_large", "failed"],
  ] as const) {
    const p = ports({ [workerSettings]: raise(code) });
    const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
    assert.deepEqual([outcome.status, outcome.error?.code, outcome.data], [status, code, null]);
    assert.equal(p.client.calls.length, 1);
  }
});

void test("nothing is read after the deadline", async () => {
  const p = workerPorts(everyMinute, { maxDuration: 60 });
  p.client.latencyMs = 25_000;
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  // The second data part starts before the deadline and arrives after it.
  assert.equal(p.client.calls.length, 3);
  assert.deepEqual(reasons(signalsOf(outcome)), [null, "deadline_exceeded", "deadline_exceeded"]);
  p.client.calls.length = 0;
  const late = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.deepEqual([late.error?.code, p.client.calls.length], ["deadline_exceeded", 0]);
});

void test("rows of another Worker or another time spoil the answer", async () => {
  const other = (at: number) => ({
    ...workerRow(at, 99, 0),
    dimensions: { bucket: seconds(at), scriptName: "somebody-else" },
  });
  for (const extra of [(at: number) => other(at), (at: number) => workerRow(at - 60 * MIN, 1, 0)]) {
    const p = workerPorts((call) => {
      const rows = everyMinute(call);
      return [...rows, extra(bucketsOf(call, MIN)[0] ?? 0)];
    });
    const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
    assert.deepEqual(new Set(reasons(signalsOf(outcome))), new Set(["scope_mismatch"]));
    assert.ok(!JSON.stringify(outcome).includes("somebody-else"));
  }
});

void test("a repeated bucket counts once and a contradictory one not at all", async () => {
  const p = workerPorts((call) => {
    const [a = 0, b = 0, c = 0] = bucketsOf(call, MIN);
    return [
      ...[workerRow(a, 1, 0), workerRow(a, 1, 0)],
      ...[workerRow(b, 1, 0), workerRow(b, 2, 0), workerRow(c, 3, 0)],
    ];
  });
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.deepEqual(values(signalsOf(outcome)), [1, null, 3]);
  assert.deepEqual(reasons(signalsOf(outcome)), [null, "conflict", null]);
});

void test("an answer with another shape is malformed, never guessed at", async () => {
  const [at] = [NOW - 13 * MIN];
  for (const data of [
    null,
    {},
    { viewer: { accounts: [] } },
    { viewer: { accounts: [{ rows: [] }, { rows: [] }] } },
    accountData({ rows: [{ ...workerRow(at, 1, 0), sum: { requests: "1", errors: 0 } }] }),
    accountData({ rows: [{ ...workerRow(at, 1, 0), extra: "x" }] }),
    accountData({ rows: [{ dimensions: { bucket: "now", scriptName: IDS.script } }] }),
  ]) {
    const p = ports({
      [workerSettings]: () => settingsData(accountData),
      [byMinute]: () => data,
    });
    const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
    assert.equal(outcome.error?.code, "malformed_response", JSON.stringify(data));
  }
  // One row without a selected field is a gap in that bucket only.
  const p = workerPorts((call) => {
    const [first = 0, ...rest] = bucketsOf(call, MIN);
    const { sum: _, ...broken } = workerRow(first, 1, 0);
    return [broken, ...rest.map((one) => workerRow(one, 1, 0))];
  });
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.deepEqual(reasons(signalsOf(outcome)), ["malformed", null, null]);
});

void test("a partial GraphQL answer is not used", async () => {
  const p = ports({
    [workerSettings]: () => settingsData(accountData),
    [byMinute]: (call) => new Incomplete(accountData({ rows: everyMinute(call) })),
  });
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery());
  assert.equal(outcome.data, null);
});

void test("the newest minutes are not final", async () => {
  const p = workerPorts(everyMinute);
  const outcome = await queryWorkerAnalytics(
    p,
    context(),
    workerQuery({ window: windowOf(NOW - 7 * MIN, NOW - 3 * MIN) }),
  );
  assert.deepEqual(reasons(signalsOf(outcome)), [null, null, "settling", "settling"]);
});

void test("HTTP status is reported as unsupported for a Worker", async () => {
  const p = workerPorts(everyMinute);
  const metricNames = ["worker.requests", "worker.http_5xx"];
  const outcome = await queryWorkerAnalytics(p, context(), workerQuery({ metricNames }));
  const status = signalsOf(outcome).find((s) => s.kind === "worker.http_5xx");
  assert.deepEqual([status?.value, status?.coverage.reason], [null, "unsupported"]);
  assert.equal(outcome.status, "partial");
});

const queueQuery = (metricNames: string[], fields: object = {}) => ({
  queueAlias: "previews",
  scopeAlias: "main",
  metricNames,
  window: lastMinutes(1),
  granularity: "minute",
  ...fields,
});
const queuePorts = (rows: (at: number) => object[]) =>
  ports({
    "signals.queue_operations.settings": () => settingsData(accountData),
    "signals.queue_operations.by_minute": (call) =>
      accountData({ rows: bucketsOf(call, MIN).flatMap(rows) }),
    "queues.metrics.get": () => ({
      backlog_count: 7,
      backlog_bytes: 700,
      oldest_message_timestamp_ms: NOW - 90_000,
    }),
  });

void test("queue operations become counts by result", async () => {
  const p = queuePorts((at) => [
    queueRow(at, "WriteMessage", "", 9),
    queueRow(at, "ReadMessage", "", 3, 1000),
    queueRow(at, "ReadMessage", "fail", 1, 5000),
    queueRow(at, "DeleteMessage", "success", 4),
    queueRow(at, "DeleteMessage", "dlq", 2),
  ]);
  const outcome = await queryQueueMetrics(
    p,
    context(),
    queueQuery([
      ...["queue.written", "queue.consumed", "queue.dead_lettered", "queue.delivery_failed"],
      "queue.lag",
    ]),
  );
  const byKind = Object.fromEntries(signalsOf(outcome).map((s) => [s.kind, s.value]));
  assert.deepEqual(byKind, {
    "queue.written": 9,
    "queue.consumed": 4,
    "queue.dead_lettered": 2,
    // The bucket was measured and has no such row.
    "queue.delivery_failed": 0,
    // Weighted by messages.
    "queue.lag": 2000,
  });
});

void test("a silent queue is unknown and not healthy", async () => {
  const p = queuePorts(() => []);
  const outcome = await queryQueueMetrics(p, context(), queueQuery(["queue.dead_lettered"]));
  assert.deepEqual(values(signalsOf(outcome)), [null]);
  const window = windowOf(NOW - 2 * HOUR, NOW - HOUR);
  const quiet = ports({
    "signals.queue_operations.settings": () => settingsData(accountData),
    "signals.queue_operations.by_hour": () => accountData({ rows: [] }),
  });
  const health = await inspectServiceHealth(quiet, context(), {
    ...{ resourceKind: "queue", resourceAlias: "previews", scopeAlias: "main", window },
  });
  assert.equal(health.data?.assessment, "unknown");
});

void test("the backlog of this moment is approximate, and an unknown age stays unknown", async () => {
  const names = ["queue.backlog_now", "queue.oldest_message_age"];
  const p = queuePorts(() => []);
  const outcome = await queryQueueMetrics(p, context(), queueQuery(names));
  assert.deepEqual(values(signalsOf(outcome)), [7, 90_000]);
  p.client.handlers["queues.metrics.get"] = () => ({
    backlog_count: 0,
    oldest_message_timestamp_ms: 0,
  });
  const empty = await queryQueueMetrics(p, context(), queueQuery(names));
  assert.deepEqual(values(signalsOf(empty)), [0, null]);
});

const hours = windowOf(NOW - 3 * HOUR, NOW - HOUR);
const zoneRow = (at: number, count: number, sampleInterval = 1) => ({
  count,
  avg: { sampleInterval },
  dimensions: { bucket: seconds(at) },
});
const healthCheck = (id: string, status: string) => ({
  ...{ id, status, address: "origin.example.test", failure_reason: "private text" },
});
const zonePorts = (errors: (at: number) => object[], checks: () => unknown) =>
  ports({
    "signals.zone_requests.settings": () => settingsData(zoneData),
    "signals.zone_requests.by_hour": (call) =>
      zoneData({ rows: bucketsOf(call, HOUR).map((at) => zoneRow(at, 100, 10)) }),
    "signals.zone_errors.settings": () => settingsData(zoneData),
    "signals.zone_errors.by_hour": (call) =>
      zoneData({ rows: bucketsOf(call, HOUR).flatMap(errors) }),
    "health_checks.list": checks,
  });
const zoneQuery = {
  ...{ resourceKind: "zone", resourceAlias: "site", scopeAlias: "site", window: hours },
};
const checkHealth = compileSchema(SERVICE_HEALTH_OUTCOME_SCHEMA, "malformed_response");

void test("zone health joins traffic, errors and the granted checks", async () => {
  const good = zonePorts(
    () => [],
    () => [healthCheck(IDS.check, "healthy"), healthCheck("9".repeat(32), "unhealthy")],
  );
  const outcome = await inspectServiceHealth(good, context(), zoneQuery);
  checkHealth(JSON.parse(JSON.stringify(outcome)));
  // The unhealthy check is not granted to this project, so it is not even counted.
  assert.equal(outcome.data?.assessment, "no_problem_observed");
  assert.equal(outcome.data.signals.find((s) => s.kind === "health.checks")?.value, 1);
  const errors = outcome.data.signals.filter((s) => s.kind === "zone.http_5xx");
  assert.deepEqual(values(errors), [0, 0]);
  assert.equal(errors[0]?.sampling.interval, 10);
  assert.ok(!/example\.test|private text|9999/.test(JSON.stringify(outcome)));

  const bad = zonePorts(
    (at) => [zoneRow(at, 6)],
    () => [healthCheck(IDS.check, "unhealthy")],
  );
  const problem = await inspectServiceHealth(bad, context(), zoneQuery);
  assert.deepEqual(problem.data?.problems, ["zone.http_5xx", "health.checks_unhealthy"]);
});

void test("an answered check list is no proof of health", async () => {
  for (const checks of [
    () => [],
    () => [healthCheck(IDS.check, "unknown")],
    () => [healthCheck(IDS.check, "suspended")],
    () => [{ ...healthCheck(IDS.check, "healthy"), suspended: true }],
    raise("not_entitled"),
    raise("forbidden"),
  ]) {
    const outcome = await inspectServiceHealth(
      zonePorts(() => [], checks),
      context(),
      zoneQuery,
    );
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.data.assessment, "unknown");
  }
});

void test("too few requests say nothing about a Worker", async () => {
  const query = {
    ...zoneQuery,
    resourceKind: "worker",
    resourceAlias: "render",
    scopeAlias: "main",
  };
  const health = async (requests: number, errors: number) => {
    const p = workerPorts((call) =>
      bucketsOf(call, HOUR).map((at) => workerRow(at, requests, errors)),
    );
    return (await inspectServiceHealth(p, context(), query)).data?.assessment;
  };
  assert.equal(await health(5, 1), "unknown");
  assert.equal(await health(50, 0), "no_problem_observed");
  assert.equal(await health(50, 3), "problem_observed");
});

void test("hourly totals equal the sum of the rows", async () => {
  const p = workerPorts((call) => bucketsOf(call, HOUR).map((at, i) => workerRow(at, 100 + i, i)));
  const window = windowOf(NOW - 26 * HOUR, NOW - 2 * HOUR);
  const outcome = await queryWorkerAnalytics(
    p,
    context(),
    workerQuery({ window, granularity: "hour" }),
  );
  assert.equal(total(signalsOf(outcome), "worker.requests", window).value, 24 * 100 + 276);
});

void test("the query list is closed, half-open in time and has a disabled operation each", () => {
  const ids = METRIC_OPERATIONS.filter((o) => o.descriptor.transport === "graphql").map(
    (o) => o.descriptor.id,
  );
  assert.deepEqual([...ids].sort(), Object.keys(GRAPHQL_QUERIES).sort());
  assert.ok(METRIC_OPERATIONS.every((o) => o.descriptor.disabledReason !== null));
  for (const [id, text] of Object.entries(GRAPHQL_QUERIES)) {
    assert.equal(text.split("{").length, text.split("}").length, id);
    assert.ok(!/mutation|introspection|__schema/.test(text));
    if (!id.endsWith("settings")) {
      assert.match(text, /datetime_geq: \$start, datetime_lt: \$end/);
      assert.match(text, /limit: \$limit/);
    }
  }
  assert.equal(
    GRAPHQL_QUERIES["signals.queue_consumers.by_minute"],
    "query($accountTag: string!, $queueId: string!, $start: Time!, $end: Time!, $limit: uint64!) { viewer { accounts(filter: { accountTag: $accountTag }) { rows: queueConsumerMetricsAdaptiveGroups(limit: $limit, orderBy: [datetimeMinute_ASC], filter: { queueId: $queueId, datetime_geq: $start, datetime_lt: $end }) { avg { concurrency } dimensions { bucket: datetimeMinute queueId } } } } }",
  );
  assert.ok(Object.isFrozen(GRAPHQL_QUERIES));
});

void test("a full list of health checks may leave out one that fails", async () => {
  const foreign = Array.from({ length: 49 }, () => healthCheck("8".repeat(32), "healthy"));
  const list = [healthCheck(IDS.check, "healthy"), ...foreign];
  const p = zonePorts(
    () => [],
    () => list,
  );
  const outcome = await inspectServiceHealth(p, context(), zoneQuery);
  assert.equal(outcome.data?.assessment, "unknown");
  list.pop();
  const whole = await inspectServiceHealth(p, context(), zoneQuery);
  assert.equal(whole.data?.assessment, "no_problem_observed");
});

void test("a full page hides which buckets are empty", async () => {
  // Two rows fill the page, and both belong to the first minute.
  const p = ports({
    "signals.queue_operations.settings": () => settingsData(accountData),
    "signals.queue_operations.by_minute": (call) => {
      const [at = 0] = bucketsOf(call, MIN);
      const rows = Array.from({ length: Number(call.params?.["limit"]) }, () =>
        queueRow(at, "WriteMessage", "", 1),
      );
      return accountData({ rows });
    },
  });
  const outcome = await queryQueueMetrics(
    p,
    context(),
    queueQuery(["queue.written"], { window: lastMinutes(3) }),
  );
  assert.deepEqual(reasons(signalsOf(outcome)), ["truncated", "truncated", "truncated"]);
});

void test("only an unbroken view of a zone supports a good assessment", async () => {
  const good = () => [healthCheck(IDS.check, "healthy")];
  // An hour without requests is no evidence for an hour without errors.
  const p = zonePorts(() => [], good);
  p.client.handlers["signals.zone_requests.by_hour"] = (call) =>
    zoneData({ rows: [zoneRow(bucketsOf(call, HOUR)[0] ?? 0, 100)] });
  const outcome = await inspectServiceHealth(p, context(), zoneQuery);
  const errors = outcome.data?.signals.filter((s) => s.kind === "zone.http_5xx") ?? [];
  assert.deepEqual(values(errors), [0, null]);
  assert.equal(outcome.data?.assessment, "unknown");
  const few = zonePorts(() => [], good);
  few.client.handlers["signals.zone_requests.by_hour"] = (call) =>
    zoneData({ rows: bucketsOf(call, HOUR).map((at) => zoneRow(at, 2)) });
  assert.equal((await inspectServiceHealth(few, context(), zoneQuery)).data?.assessment, "unknown");
});

void test("every operation names the kind of its target and its permission", () => {
  const table = METRIC_OPERATIONS.map(({ descriptor: d, permission }) => [
    ...[d.id.replace(/\.(settings|by_hour|by_minute)$/, ""), d.scope, d.targetKind ?? "whole"],
    ...[d.permissionCandidates.join(), permission],
  ]);
  assert.deepEqual(
    [...new Set(table.map((row) => row.join(" ")))],
    [
      "signals.worker_invocations account whole Account Analytics Read absent",
      "signals.worker_invocations account worker Account Analytics Read absent",
      "signals.queue_operations account whole Account Analytics Read absent",
      "signals.queue_operations account queue Account Analytics Read absent",
      "signals.queue_backlog account whole Account Analytics Read conflict",
      "signals.queue_backlog account queue Account Analytics Read conflict",
      "signals.queue_consumers account whole Account Analytics Read absent",
      "signals.queue_consumers account queue Account Analytics Read absent",
      "signals.zone_requests zone zone Analytics Read absent",
      "signals.zone_errors zone zone Analytics Read absent",
    ],
  );
});

// Found in review

const day = windowOf(NOW - 25 * HOUR, NOW - HOUR);

void test("an outage in the last hour is not averaged away", async () => {
  const query = {
    resourceKind: "worker",
    resourceAlias: "render",
    scopeAlias: "main",
    window: day,
  };
  const health = async (requests: number, errors: number) => {
    const p = workerPorts((call) =>
      bucketsOf(call, HOUR).map((at, i) =>
        i === 23 ? workerRow(at, requests, errors) : workerRow(at, 1000, 0),
      ),
    );
    return (await inspectServiceHealth(p, context(), query)).data?.assessment;
  };
  assert.equal(await health(1000, 1000), "problem_observed");
  assert.equal(await health(1000, 0), "no_problem_observed");
  // Too few to call it a problem, and too bad to call it none.
  assert.equal(await health(10, 10), "unknown");
});

void test("a queue is judged by what is finished and not only by dead letters", async () => {
  const health = async (
    written: number,
    consumed: number,
    failed: number,
    extra: object[] = [],
  ) => {
    const p = ports({
      "signals.queue_operations.settings": () => settingsData(accountData),
      "signals.queue_operations.by_hour": (call) =>
        accountData({
          rows: bucketsOf(call, HOUR).flatMap((at) => [
            queueRow(at, "WriteMessage", "", written),
            queueRow(at, "DeleteMessage", "success", consumed),
            queueRow(at, "DeleteMessage", "fail", failed),
            ...extra.map((fields) => ({ ...queueRow(at, "DeleteMessage", "later", 1), ...fields })),
          ]),
        }),
    });
    const query = { resourceKind: "queue", resourceAlias: "previews", scopeAlias: "main" };
    return (await inspectServiceHealth(p, context(), { ...query, window: day })).data;
  };
  assert.deepEqual((await health(100, 0, 300))?.problems, [
    "queue.delivery_failed",
    "queue.consumed",
  ]);
  assert.deepEqual((await health(100, 0, 0))?.problems, ["queue.consumed"]);
  assert.equal((await health(100, 80, 0))?.assessment, "unknown");
  assert.equal((await health(100, 100, 1))?.assessment, "no_problem_observed");
  // An outcome that nobody here knows could be a failure.
  const odd = await health(100, 100, 0, [{}]);
  assert.equal(odd?.assessment, "unknown");
  assert.ok(odd.signals.every((s) => s.value === null && s.coverage.reason === "schema_drift"));
});

void test("an answer that would be too large is refused before anything is asked", async () => {
  const settings = () => settingsData(accountData);
  const rows = () => accountData({ rows: [] });
  const p = ports({
    "signals.queue_operations.settings": settings,
    "signals.queue_operations.by_minute": rows,
  });
  const ask = (minutes: number) =>
    queryQueueMetrics(p, context(), {
      ...{ queueAlias: "previews", scopeAlias: "main", granularity: "minute" },
      metricNames: ["queue.written", "queue.consumed", "queue.dead_lettered", "queue.lag"],
      window: lastMinutes(minutes),
    });
  for (const minutes of [91, 180, 360]) {
    const refused = await ask(minutes);
    assert.equal(refused.error?.code, "invalid_request");
    assert.equal(refused.provenance.requests, 0);
  }
  assert.equal(p.client.calls.length, 0);
  assert.equal(signalsOf(await ask(90)).length, MAX_ANSWER_POINTS);
});

void test("the largest answer fits the size limit of a tool", () => {
  const longest = (list: readonly string[]) =>
    list.reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a));
  const { kind, unit } = METRIC_KINDS.map((one) => ({ kind: one, unit: METRICS[one].unit })).reduce(
    (a, b) => ((a.kind + a.unit).length >= (b.kind + b.unit).length ? a : b),
  );
  const name = `a${"b".repeat(62)}`;
  const signal = parseSignal({
    ...{ version: 1, project: name, environment: "production", kind, scopeAlias: name, unit },
    ...{ windowStart: "2026-01-10T10:00:00.000Z", windowEnd: "2026-01-10T10:01:00.000Z" },
    ...{ value: null, sampling: { method: "adaptive", interval: 1234.567890123456 } },
    coverage: { state: "none", reason: longest(GAP_REASONS) },
    ...{ observedAt: "2026-01-10T12:00:00.000Z", receiptRef: `sha256:${"a".repeat(64)}` },
    ...{ origin: longest(ORIGINS), evidenceClass: "synthetic" },
  });
  // A value takes 16 characters more than null. The rest is room for the envelope.
  const size = (JSON.stringify(signal).length + 16 + 1) * (MAX_ANSWER_POINTS + 2);
  assert.ok(size < 240 * 1024, `${size}`);
});
