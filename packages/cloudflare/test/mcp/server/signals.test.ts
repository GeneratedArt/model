import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createManifest,
  type ManifestEntry,
  S3_OPERATIONS,
  SELECTIONS,
  UPSTREAM,
} from "../../../src/core/operations/index.ts";
import { CATALOGUE, manifestView, schemaProblems } from "../../../src/mcp/registry/index.ts";
import {
  HOST_MANIFEST,
  SIGNAL_TOOL_IDS,
  tighten,
  withSignals,
} from "../../../src/mcp/server/index.ts";
import { SECURITY_ENTRIES } from "../../../src/signals/logs/index.ts";
import { METRIC_ENTRIES } from "../../../src/signals/metrics/index.ts";
import { answer, grant, id, keys } from "../../identity/grants/world.ts";
import {
  accountData,
  receipt,
  seconds,
  settingsData,
  zoneData,
} from "../../signals/contracts/provider.ts";
import { queue, setUp } from "./hosted.ts";

// Metrics, logs, cost and incidents through the whole connector. Only the provider is made up.

const MINUTE = 60_000;
const enabled = (entry: ManifestEntry): ManifestEntry => ({
  ...entry,
  descriptor: { ...entry.descriptor, disabledReason: null },
});
/** As if somebody had checked the permissions of the metric and log queries. Nobody has. */
const LOGS = "telemetry.events.query";
const named = SELECTIONS.map((one) => (one.id === LOGS ? { ...one, disabled: null } : one));
const CHECKED = createManifest(named, UPSTREAM, {
  extra: [...S3_OPERATIONS, ...[...METRIC_ENTRIES, ...SECURITY_ENTRIES].map(enabled)],
});
const metricOperations = METRIC_ENTRIES.map(({ descriptor }) => descriptor.id);
const securityOperations = SECURITY_ENTRIES.map(({ descriptor }) => descriptor.id);

type World = Awaited<ReturnType<typeof setUp>>;
const lastHour = ({ world }: World) => {
  const end = Math.floor(world.clock.now() / (60 * MINUTE)) * 60 * MINUTE;
  const at = (ms: number) => new Date(ms).toISOString();
  return { start: at(end - 60 * MINUTE), end: at(end) };
};
const queueNow = {
  allowedToolIds: ["query_queue_metrics"],
  allowedOperationIds: ["queues.metrics.get"],
  resourceAliases: ["jobs-queue"],
};
const depth = (host: World) => ({
  ...{ queueAlias: "jobs-queue", scopeAlias: "shared", granularity: "hour" },
  ...{ metricNames: ["queue.backlog_now", "queue.oldest_message_age"], window: lastHour(host) },
});

test("every signal tool is registered as strictly as any other", () => {
  const tools = withSignals(CATALOGUE, manifestView(HOST_MANIFEST));
  const signals = tools.filter((tool) => SIGNAL_TOOL_IDS.includes(tool.id));
  assert.equal(signals.length, 11);
  for (const tool of signals) {
    const draft = CATALOGUE.find(({ id: own }) => own === tool.id)!;
    assert.deepEqual(schemaProblems(tool.inputSchema, "input"), [], tool.id);
    assert.deepEqual(schemaProblems(tool.outputSchema, "output"), [], tool.id);
    for (const key of ["risk", "scopeClass", "approvalClass", "enabled"] as const)
      assert.equal(tool[key], draft[key], tool.id);
    assert.equal(tool.version, draft.version + 1, "another schema is another version");
  }
  assert.deepEqual(
    tools.filter((tool) => !SIGNAL_TOOL_IDS.includes(tool.id)),
    CATALOGUE.filter((tool) => !SIGNAL_TOOL_IDS.includes(tool.id)),
  );
  assert.throws(
    () =>
      withSignals(
        CATALOGUE.filter((t) => t.id !== "query_logs"),
        manifestView(HOST_MANIFEST),
      ),
    TypeError,
  );
});

test("a schema becomes stricter and never looser", () => {
  assert.deepEqual(tighten({ type: ["number", "null"], minimum: 1 }), {
    anyOf: [{ type: "number", minimum: 1 }, { type: "null" }],
  });
  const words = tighten({ type: ["string", "null"], enum: ["a"] });
  assert.deepEqual(words, { anyOf: [{ type: "string", enum: ["a"] }] });
  assert.deepEqual(tighten({ type: ["string", "null"], enum: ["a", null] }), {
    anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }],
  });
  const strict = tighten({ type: "string", enum: ["a", null] });
  assert.deepEqual(strict, { type: "string", enum: ["a"] });
  assert.deepEqual(tighten({ enum: ["a", null] }), { anyOf: [{ enum: ["a"] }, { type: "null" }] });
  assert.deepEqual(tighten({ type: "string", maxLength: 5 }), { type: "string", maxLength: 5 });
  assert.deepEqual(tighten({ type: "array", items: { type: "string" } }), {
    ...{ type: "array", maxItems: 100, items: { type: "string", maxLength: 200 } },
  });
  // A field may be called like a keyword.
  const field = { type: "object", properties: { type: { type: "string" }, items: { const: 1 } } };
  assert.deepEqual(tighten(field), {
    ...{ type: "object" },
    properties: { type: { type: "string", maxLength: 200 }, items: { const: 1 } },
  });
});

test("a queue's present backlog is read under the name of the shared manifest", async () => {
  const host = await setUp(queueNow, [queue("jobs-queue", "private-queue")], {
    permissions: ["Queues Read"],
  });
  const { http, world, invoke } = host;
  const { respond } = http;
  const metrics = {
    backlog_count: 7,
    backlog_bytes: 10,
    oldest_message_timestamp_ms: world.clock.now() - MINUTE,
  };
  http.respond = (request, ...rest) =>
    request.url.endsWith("/metrics")
      ? Promise.resolve(answer({ success: true, errors: [], result: metrics }))
      : respond(request, ...rest);
  const got = await invoke("query_queue_metrics", depth(host));
  assert.equal(got.status, "ok", JSON.stringify(got.error));
  const { signals } = got.data as { signals: { kind: string; value: number }[] };
  assert.deepEqual(
    signals.map((s) => [s.kind, s.value]),
    [
      ["queue.backlog_now", 7],
      ["queue.oldest_message_age", MINUTE],
    ],
  );
  assert.equal(http.requests.length, 1);
  assert.doesNotMatch(
    JSON.stringify(got),
    new RegExp(`private-queue|${id("queue jobs-queue")}|${id("account shared")}`),
  );
});

test("without the grant, another account or a sound request nothing is sent", async () => {
  const host = await setUp(queueNow, [queue("jobs-queue", "private-queue")], {
    permissions: ["Queues Read"],
  });
  const { http, invoke } = host;
  const good = depth(host);
  const refused = [
    ["query_queue_metrics", { ...good, queueAlias: "mail-queue" }],
    ["query_queue_metrics", { ...good, scopeAlias: "own" }],
    ["query_queue_metrics", { ...good, metricNames: ["worker.requests"] }],
    ["query_queue_metrics", { ...good, approved: true }],
    ["query_worker_analytics", good],
  ] as const;
  for (const [tool, input] of refused) {
    const { status, data } = await invoke(tool, input);
    assert.ok(["denied", "failed"].includes(status) && data === null, status);
  }
  const { status } = await invoke("query_queue_metrics", good, { principalId: "stranger" });
  assert.equal(status, "denied");
  assert.equal(http.requests.length, 0);
});

test("the tools whose operations nobody has checked are not offered and send nothing", async () => {
  const host = await setUp({
    allowedToolIds: SIGNAL_TOOL_IDS,
    allowedOperationIds: ["queues.metrics.get", "health_checks.list", "telemetry.events.query"],
  });
  assert.deepEqual(
    host.connector
      .tools(host.world.context())
      .map((tool) => tool.name)
      .sort(),
    [
      ...["create_incident_report", "inspect_billing", "inspect_incident"],
      ...["inspect_service_health", "inspect_usage", "query_queue_metrics"],
    ],
  );
  for (const [tool, input] of [
    ["inspect_billing", { scopeAlias: "shared", window: lastHour(host) }],
    ["inspect_security_events", { ...{ zoneAlias: "main-zone", scopeAlias: "shared" } }],
  ] as const)
    assert.notEqual((await host.invoke(tool, input)).status, "ok");
  assert.equal(host.http.requests.length, 0);
});

const DAY = 24 * 60 * MINUTE;
const usage = async (rows: (day: (n: number) => string) => object[], ownsAccount = false) => {
  const host = await setUp(
    {
      allowedToolIds: ["inspect_usage", "inspect_billing"],
      allowedOperationIds: ["billing.usage.query"],
    },
    [],
    { permissions: ["Billing Read"], ownsAccount: () => ownsAccount },
  );
  const start = Math.floor(host.world.clock.now() / DAY) * DAY - 10 * DAY;
  const day = (n: number) => new Date(start + n * DAY).toISOString();
  host.http.respond = () =>
    Promise.resolve(answer({ success: true, errors: [], result: rows(day) }));
  const input = { scopeAlias: "shared", window: { start: day(0), end: day(2) } };
  const sent = () => host.http.requests.map(({ body }) => JSON.parse(String(body)) as object);
  return { ...host, input, day, sent };
};
const row = (day: (n: number) => string, n: number, more: object = {}) => ({
  ...{ ChargePeriodStart: day(n), ChargePeriodEnd: day(n + 1), ConsumedUnit: "Requests" },
  ...{ x_BillableMetricId: "workers_requests", ConsumedQuantity: 5, ...more },
});
const metricKeys = ["workers_requests"];

test("usage of a shared account shows only the granted zone, and its cost is not asked for", async () => {
  const { invoke, http, input, day, sent } = await usage((at) => [
    row(at, 0, { x_ZoneId: id("zone main") }),
    row(at, 1, { x_ZoneId: id("zone other"), ConsumedQuantity: 987_654 }),
  ]);
  const got = await invoke("inspect_usage", { ...input, metricKeys });
  assert.equal(got.status, "partial", JSON.stringify(got.error));
  const { lines } = got.data as { lines: { attributedTo: string; quantity: number }[] };
  assert.deepEqual(
    lines.map((line) => [line.attributedTo, line.quantity]),
    [["main-zone", 5]],
  );
  assert.deepEqual([...got.provenance.coverage.missing].sort(), [
    "shared_usage: not_attributed",
    "workers_requests: days_without_a_row",
  ]);
  assert.doesNotMatch(JSON.stringify(got), new RegExp(`987654|${id("zone other")}`));
  assert.deepEqual(sent(), [
    {
      ...{ Metric: "usage", TimePeriod: { From: day(0), To: day(2) }, Granularity: "DAILY" },
      GroupBy: [{ Type: "DIMENSION", Key: "zone_id" }],
    },
  ]);
  assert.equal((await invoke("inspect_billing", input)).error?.code, "policy_denied");
  assert.equal(http.requests.length, 1);
});

test("the cost of an account that is the project's own is read", async () => {
  const priced = { BilledCost: 1.5, BillingCurrency: "USD" };
  const { invoke, input, sent } = await usage(
    (at) => [row(at, 0, priced), row(at, 1, priced)],
    true,
  );
  const got = await invoke("inspect_billing", input);
  assert.equal(got.error, null, JSON.stringify(got.error));
  assert.equal((got.data as { lines: object[] }).lines.length, 2);
  assert.equal((sent()[0] as { Metric: string }).Metric, "cost");
});

test("metrics, zone events and Worker logs pass the broker once their operations are on", async () => {
  const host = await setUp(
    {
      allowedToolIds: ["query_worker_analytics", "query_security_events", "query_logs"],
      allowedOperationIds: [...metricOperations, ...securityOperations, LOGS],
    },
    [],
    {
      permissions: [
        ...["Account Analytics Read", "Analytics Read", "Zone Analytics Read"],
        ...["Firewall Services Read", "Workers Observability Read"],
      ],
      manifest: CHECKED,
    },
  );
  const { http, invoke } = host;
  const window = lastHour(host);
  const script = "alpha-api-development";
  const time = Date.parse(window.start) + 30 * MINUTE;
  const line = {
    timestamp: time,
    $metadata: { id: "event-1", level: "info", message: "SELECT private", service: script },
    $workers: { scriptName: script, outcome: "ok" },
  };
  const event = { datetime: seconds(time), action: "block", source: "waf" };
  http.respond = ({ url, body }) => {
    if (url.endsWith("/telemetry/query"))
      return Promise.resolve(
        answer({ success: true, errors: [], result: { events: { count: 1, events: [line] } } }),
      );
    const { query } = JSON.parse(String(body)) as { query: string };
    const data = query.includes("settings") ? settingsData(zoneData) : zoneData({ rows: [event] });
    return Promise.resolve(answer({ data, errors: null }));
  };
  const events = await invoke("query_security_events", {
    ...{ zoneAlias: "main-zone", scopeAlias: "main-zone", window, eventKinds: ["block"], limit: 5 },
  });
  assert.equal((events.data as { events: object[] }).events.length, 1, JSON.stringify(events));
  assert.deepEqual(
    http.requests.map(
      ({ body }) =>
        (JSON.parse(String(body)) as { variables: { zoneTag: string } }).variables.zoneTag,
    ),
    [id("zone main"), id("zone main")],
  );

  const asked = { resourceAlias: "api-dev", scopeAlias: "shared", window, limit: 10 };
  const logs = await invoke("query_logs", { ...asked, level: null, cursor: null });
  assert.equal((logs.data as { records: object[] }).records.length, 1, JSON.stringify(logs));
  assert.doesNotMatch(JSON.stringify([events, logs]), /private|alpha-api-development/);
  const { dry, parameters } = JSON.parse(String(http.requests[2]!.body)) as {
    dry: boolean;
    parameters: { filters: { key?: string; value?: string }[] };
  };
  assert.equal(dry, true);
  const { key, value } = parameters.filters[1]!;
  assert.deepEqual([key, value], ["$metadata.service", script]);
  const foreign = { ...asked, resourceAlias: "beta-only", level: null, cursor: null };
  assert.equal((await invoke("query_logs", foreign)).status, "denied");

  // The limits are about the whole account, so that query needs the account in the grant.
  http.respond = ({ body }) => {
    const { query } = JSON.parse(String(body)) as { query: string };
    const row = {
      ...{ sum: { requests: 7, errors: 0 }, quantiles: { cpuTimeP50: 200, cpuTimeP99: 900 } },
      dimensions: { bucket: window.start.replace(".000Z", "Z"), scriptName: script },
    };
    const data = query.includes("settings")
      ? settingsData(accountData)
      : accountData({ rows: [row] });
    return Promise.resolve(answer({ data, errors: null }));
  };
  const metrics = await invoke("query_worker_analytics", {
    ...{ workerAlias: "api-dev", scopeAlias: "shared", granularity: "hour", window },
    metricNames: ["worker.requests"],
  });
  assert.deepEqual(
    (metrics.data as { signals: { value: number }[] }).signals.map(({ value }) => value),
    [7],
    JSON.stringify(metrics),
  );
  assert.deepEqual(
    http.requests.slice(3).map(({ body }) => {
      const { variables } = JSON.parse(String(body)) as { variables: Record<string, unknown> };
      return [variables["accountTag"], variables["scriptName"]];
    }),
    [
      [id("account shared"), undefined],
      [id("account shared"), script],
    ],
  );
});

test("an incident goes from a failed build to a private draft, with what nobody could read", async () => {
  const at = (minutes: number) => new Date(now - minutes * MINUTE).toISOString();
  const system = { workers: ["api-dev"], queues: [] as string[], receipts: [] as object[] };
  const host = await setUp(
    {
      allowedToolIds: ["create_incident_report", "inspect_incident"],
      allowedOperationIds: metricOperations,
    },
    [],
    {
      permissions: ["Account Analytics Read"],
      manifest: CHECKED,
      systemOf: ({ projectKey }, scope) =>
        projectKey === "alpha" && scope === "shared" ? (system as never) : null,
    },
  );
  const { http, world, invoke } = host;
  const now = world.clock.now();
  const failed = receipt({
    ...{ project: "alpha", outcome: "fail", reasonCode: "check_failed" },
    ...{ startedAt: at(25), finishedAt: at(20), createdAt: at(20) },
  });
  system.receipts.push({ receipt: failed, alias: "site-build", kind: "build" });
  const window = lastHour(host);
  const made = await invoke("create_incident_report", { scopeAlias: "shared", window });
  assert.equal(made.status, "partial", JSON.stringify(made.error));
  const { packets } = made.data as {
    packets: { report: { incident: { fingerprint: string } }; draft: { posted: boolean } }[];
  };
  assert.equal(packets.length, 1);
  assert.equal(packets[0]!.draft.posted, false);
  // The provider knows nothing about the metrics, and the log query is not granted. Both are named.
  const { missing } = made.provenance.coverage;
  assert.ok(missing.includes("worker/api-dev: not_found"), missing.join());
  assert.ok(missing.includes("logs/api-dev: policy_denied"), missing.join());
  assert.equal(http.requests.length, 1);

  const incidentDigest = packets[0]!.report.incident.fingerprint;
  const again = await invoke("inspect_incident", { incidentDigest });
  assert.deepEqual(again.data, packets[0]);
  assert.equal((await invoke("inspect_incident", { incidentDigest: failed.digest })).data, null);
  // Another caller of the project does not open it, not even with the digest. Nor does this one
  // after its grant changed, because the report may hold what it can no longer read.
  const inspect = (principalId?: string) =>
    invoke("inspect_incident", { incidentDigest }, principalId ? { principalId } : {});
  const other = { allowedToolIds: ["inspect_incident"], allowedOperationIds: metricOperations };
  const load = (over: object) =>
    world.identity.grants.loadGrant(
      keys.issuer.seal("project-grant", grant({ ...other, ...over })),
    );
  load({ principalId: "ops-b", resourceAliases: ["jobs-dev"] });
  const theirs = await inspect("ops-b");
  assert.equal(theirs.data, null);
  assert.notEqual(theirs.status, "denied", "the tool itself is granted");
  assert.deepEqual((await inspect()).data, packets[0]);
  load({ revision: 2, allowedToolIds: ["create_incident_report", "inspect_incident"] });
  assert.equal((await inspect()).data, null);
  const elsewhere = await invoke("create_incident_report", { scopeAlias: "main-zone", window });
  assert.deepEqual([elsewhere.data, elsewhere.error?.code], [null, "policy_denied"]);
});

test("a cancelled call of a signal tool sends no further request", async () => {
  const host = await setUp(
    { allowedToolIds: ["query_security_events"], allowedOperationIds: securityOperations },
    [],
    { permissions: ["Analytics Read"], manifest: CHECKED },
  );
  const { http, connector, world } = host;
  const controller = new AbortController();
  // The provider answers the first request although the caller has already given up.
  http.respond = () => {
    controller.abort();
    return Promise.resolve(answer({ data: settingsData(zoneData), errors: null }));
  };
  const input = {
    ...{ zoneAlias: "main-zone", scopeAlias: "main-zone", window: lastHour(host) },
    ...{ eventKinds: ["block"], limit: 5 },
  };
  const context = world.context({ requestId: "request-cancelled" });
  const got = await world.clock.drive(
    connector.invoke("query_security_events", input, context, controller.signal),
  );
  assert.equal(got.error?.code, "cancelled");
  assert.equal(await world.clock.drive(connector.close()), true);
  assert.equal(http.requests.length, 1);
});
