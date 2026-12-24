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
import { querySecurityEvents, SECURITY_ENTRIES } from "@generatedart/cloudflare/signals/logs";
import { METRIC_ENTRIES, queryWorkerAnalytics } from "@generatedart/cloudflare/signals/metrics";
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

function connect(entries: readonly ManifestEntry[], ...answers: Answer[]) {
  const http = new ScriptedHttp();
  http.answers.push(...answers);
  const clock = new VirtualClock(NOW);
  const authorizer = new FixtureAuthorizer();
  authorizer.rule = () => true;
  const names = directory();
  const client = new CloudflareTransport({
    ...{ http, clock, authorizer, directory: names },
    ...{ broker: new FixtureBroker(), audit: new FixtureAudit(), random: () => 1 },
    manifest: createManifest(SELECTIONS, UPSTREAM, { extra: entries }),
  });
  return { http, clock, authorizer, ports: { client, clock, directory: names } };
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
      ...{ zoneAlias: "site", scopeAlias: "main", window, eventKinds: ["block"], limit: 5 },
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
