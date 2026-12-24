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
import { answer, id } from "../../identity/grants/world.ts";
import { receipt } from "../../signals/contracts/provider.ts";
import { queue, setUp } from "./hosted.ts";

// Metrics, logs, cost and incidents through the whole connector. Only the provider is made up.

const MINUTE = 60_000;
const enabled = (entry: ManifestEntry): ManifestEntry => ({
  ...entry,
  descriptor: { ...entry.descriptor, disabledReason: null },
});
/** As if somebody had checked the permissions of the metric queries. Nobody has. */
const CHECKED = createManifest(SELECTIONS, UPSTREAM, {
  extra: [...S3_OPERATIONS, ...METRIC_ENTRIES.map(enabled), ...SECURITY_ENTRIES],
});
const metricOperations = METRIC_ENTRIES.map(({ descriptor }) => descriptor.id);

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
      ...["create_incident_report", "inspect_incident", "inspect_service_health"],
      "query_queue_metrics",
    ],
  );
  for (const [tool, input] of [
    ["inspect_billing", { scopeAlias: "shared", window: lastHour(host) }],
    ["inspect_security_events", { ...{ zoneAlias: "main-zone", scopeAlias: "shared" } }],
  ] as const)
    assert.notEqual((await host.invoke(tool, input)).status, "ok");
  assert.equal(host.http.requests.length, 0);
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
  // The broker signs no GraphQL yet, even if the operation is enabled and granted. The log
  // query is not in the manifest. Both are named.
  const { missing } = made.provenance.coverage;
  assert.ok(missing.includes("worker/api-dev: policy_denied"), missing.join());
  assert.ok(missing.includes("logs/api-dev: operation_disabled"), missing.join());
  assert.equal(http.requests.length, 0);

  const incidentDigest = packets[0]!.report.incident.fingerprint;
  const again = await invoke("inspect_incident", { incidentDigest });
  assert.deepEqual(again.data, packets[0]);
  assert.equal((await invoke("inspect_incident", { incidentDigest: failed.digest })).data, null);
  const elsewhere = await invoke("create_incident_report", { scopeAlias: "main-zone", window });
  assert.deepEqual([elsewhere.data, elsewhere.error?.code], [null, "policy_denied"]);
});
