import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Context,
  type CredentialBroker,
  type HttpFailure,
  type HttpRequest,
  type ResourceRef,
} from "../../../src/core/contracts/index.ts";
import { FixtureAudit, fixtureContext } from "../../../src/core/fixtures/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { CloudflareTransport } from "../../../src/core/transport/index.ts";
import { signalClient } from "../../../src/mcp/server/signals.ts";
import { matchRoute, ROUTES } from "../../../src/qualification/mock/catalogue.ts";
import {
  accountByAlias,
  connectorClock,
  findLeaks,
  MockBroker,
  MockCloudflare,
  MockDirectory,
  MockHttpPort,
} from "../../../src/qualification/mock/index.ts";
import { inspectUsage, QueryBudget } from "../../../src/signals/usage/index.ts";

const API = "https://api.cloudflare.com/client/v4";
const alpha = accountByAlias("alpha");
const beta = accountByAlias("beta");
const context: Context = fixtureContext();

const read = async (body: AsyncIterable<Uint8Array>): Promise<string> => {
  const pieces: Uint8Array[] = [];
  for await (const piece of body) pieces.push(piece);
  return Buffer.concat(pieces).toString("utf8");
};

const request = (mock: MockCloudflare, path: string, more: Partial<HttpRequest> = {}) => ({
  method: "GET" as const,
  url: `${API}${path}`,
  headers: { authorization: mock.authorization("alpha-dev") },
  body: null,
  ...more,
});

const ref = (kind: ResourceRef["kind"], alias: string, scopeAlias = "alpha"): ResourceRef => ({
  ...{ kind, alias, scopeAlias, environment: "development" },
});

void test("the mock answers every operation in the connector's manifest", () => {
  // The two lists were written by different people from different sources.
  const mocked = new Map(
    ROUTES.map((route) => [
      `${route.method} ${route.template.replaceAll(/\{[^}]*\}/gu, "{}")}`,
      route,
    ]),
  );
  const missing: string[] = [];
  const different: string[] = [];
  for (const { descriptor, itemsAt } of MANIFEST.list()) {
    if (descriptor.transport !== "rest") continue;
    const key = `${String(descriptor.method)} ${(descriptor.path ?? "").replaceAll(/\{[^}]*\}/gu, "{}")}`;
    const route = mocked.get(key);
    if (route === undefined) {
      missing.push(descriptor.id);
      continue;
    }
    const style = {
      single: "none",
      unpaged: "none",
      token: "cursor",
      page: "page",
      cursor: "cursor",
    };
    if (route.paging.style !== style[descriptor.pagination.mode]) {
      different.push(`${descriptor.id}: paging ${route.paging.style}`);
    }
    if (route.paging.style !== "none" && (route.paging.items ?? "") !== itemsAt) {
      different.push(`${descriptor.id}: items`);
    }
    const changes = !["READ", "PLAN"].includes(descriptor.risk);
    if (route.mutation !== changes) different.push(`${descriptor.id}: risk ${descriptor.risk}`);
  }
  assert.deepEqual(different, []);
  // The provider deprecated this one, and the manifest keeps it off.
  assert.deepEqual(missing, ["billing.usage.get"]);
});

void test("the port streams an answer in uneven pieces and counts what was read", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const signal = mock.clock.deadline(5000);
  const answer = await port.send(request(mock, `/accounts/${alpha.id}/workers/scripts`), signal);
  assert.equal(port.synthetic, true);
  assert.equal(answer.status, 200);
  assert.equal(port.delivered[0], 0);
  const body = await read(answer.body);
  assert.equal(port.delivered[0], Buffer.byteLength(body));
  assert.equal((JSON.parse(body) as { success: boolean }).success, true);
  mock.verify();
});

void test("the port says whether a request may have arrived", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const sent = async (signal: AbortSignal) => {
    let seen: unknown;
    await port.send(request(mock, "/zones"), signal).catch((error: unknown) => {
      seen = error;
    });
    return (seen as HttpFailure).sent;
  };
  assert.equal(await sent(AbortSignal.abort()), false);
  assert.equal(mock.recorder.requests.length, 0);
  mock.fault({ fault: { kind: "stalled" } });
  assert.equal(await sent(mock.clock.deadline(500)), true);
  mock.fault({ fault: { kind: "connection_reset" } });
  assert.equal(await sent(mock.clock.deadline(500)), true);
  mock.verify();
});

void test("the port does not turn a broken contract into a network failure", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const { signal } = new AbortController();
  const bad = request(mock, "/zones", { url: "https://example.test/zones" });
  await assert.rejects(port.send(bad, signal), { rule: "network_denied" });
  await assert.rejects(port.send(request(mock, "/unknown"), signal), {
    rule: "unexpected_request",
  });
});

void test("the clock counts from 2026 and cancels timers", async () => {
  const mock = new MockCloudflare({ automaticClock: false });
  const clock = connectorClock(mock);
  assert.equal(new Date(clock.now()).toISOString(), "2026-01-01T00:00:00.000Z");
  const ran: string[] = [];
  clock.after(10, () => ran.push("ten"));
  clock.after(20, () => ran.push("cancelled"))();
  await mock.clock.advance(100);
  assert.deepEqual(ran, ["ten"]);
  assert.equal(mock.clock.pending, 0);
});

void test("a rotated credential stops at once, and its lease says so", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const rotating = new MockBroker(mock, "alpha-read");
  const broker: CredentialBroker = rotating;
  const entry = MANIFEST.get("workers.scripts.list").descriptor;
  const lease = await broker.acquire(context, entry);
  assert.equal(JSON.stringify(lease).includes("fixture-credential"), false);
  const url = `/accounts/${alpha.id}/workers/scripts`;
  const status = async (from: typeof lease) => {
    const plain = request(mock, url, { headers: {} });
    const headers = await from.sign(plain, null);
    return (await port.send({ ...plain, headers }, mock.clock.deadline(5000))).status;
  };
  assert.equal(await status(lease), 200);
  rotating.rotate();
  assert.equal(lease.revoked.aborted, true);
  assert.equal(await status(lease), 401);
  assert.equal(await status(await broker.acquire(context, entry)), 200);
  rotating.rotate();
  await assert.rejects(broker.acquire(context, entry), { code: "credential_unavailable" });
});

void test("aliases resolve only inside the granted scopes, in both directions", () => {
  const mock = new MockCloudflare();
  const directory = new MockDirectory(mock, "alpha", ["alpha-main"]);
  const worker = directory.resolve(context, ref("worker", "gallery-api"));
  assert.deepEqual(worker?.pathIds, { account_id: alpha.id, script_name: "gallery-api" });
  const zone = directory.resolve(context, ref("zone", "alpha-main", "alpha-main"));
  assert.deepEqual(zone?.pathIds, { zone_id: alpha.zones[0]?.id });

  for (const denied of [
    ref("zone", "alpha-second", "alpha-second"),
    ref("account", "beta", "beta"),
    ref("worker", "gallery-api", "beta"),
    ref("worker", "absent"),
    ref("account", "alpha-main", "alpha-main"),
  ]) {
    assert.equal(directory.resolve(context, denied), null);
  }
  const database = directory.resolve(context, ref("d1_database", "gallery"));
  const id = database?.pathIds["database_id"] ?? "";
  assert.equal(directory.aliasOf(context, "d1_database", "alpha", id)?.alias, "gallery");
  assert.equal(directory.aliasOf(context, "account", "alpha", beta.id), null);
  const [main, second] = alpha.zones;
  const zoneOf = (id = "") => directory.aliasOf(context, "zone", "alpha", id)?.alias;
  assert.deepEqual([zoneOf(main?.id), zoneOf(second?.id)], ["alpha-main", undefined]);
  assert.deepEqual(findLeaks(directory.aliasOf(context, "d1_database", "alpha", id), "alpha"), []);
});

void test("every collection keeps the two accounts apart", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const paths = ROUTES.filter(
    (route) =>
      route.method === "GET" && /^\/accounts\/\{account_id\}\/[^{]+$/u.test(route.template),
  )
    .filter((route) => route.permission !== null && route.operation !== "audit.list")
    .map((route) => route.template);
  assert.equal(paths.length, 18);
  for (const template of paths) {
    const url = (id: string) => template.replace("{account_id}", id);
    const signal = mock.clock.deadline(60_000);
    const own = await port.send(request(mock, url(alpha.id)), signal);
    assert.equal(own.status, 200, template);
    const foreign = findLeaks(await read(own.body), "alpha").filter(
      (leak) => !leak.includes("secret"),
    );
    assert.deepEqual(foreign, [], template);
    const other = await port.send(request(mock, url(beta.id)), signal);
    assert.equal(other.status, 403, template);
  }
  mock.verify();
});

void test("a cursor is found where each endpoint documents it", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const get = async (path: string) => {
    const answer = await port.send(request(mock, path), mock.clock.deadline(5000));
    return JSON.parse(await read(answer.body)) as {
      result: { cursor?: string; lines?: unknown[] };
      result_info: { cursors?: { after?: string }; next_page_token?: string };
    };
  };
  const rulesets = `/accounts/${alpha.id}/rulesets?per_page=1`;
  const first = await get(rulesets);
  const after = first.result_info.cursors?.after ?? "";
  assert.deepEqual((await get(`${rulesets}&cursor=${after}`)).result_info.cursors, {});

  const containers = `/accounts/${alpha.id}/containers/applications?per_page=1`;
  const token = (await get(containers)).result_info.next_page_token ?? "";
  const last = await get(`${containers}&page_token=${token}`);
  assert.equal(last.result_info.next_page_token, null);

  const build = mock.store.listLatest("item", "alpha", "worker_build")[0]?.document["build_uuid"];
  let logs = `/accounts/${alpha.id}/builds/builds/${typeof build === "string" ? build : ""}/logs`;
  const base = logs;
  let lines = 0;
  for (let page = 0; page < 3; page += 1) {
    const { result } = await get(logs);
    lines += result.lines?.length ?? 0;
    logs = `${base}?cursor=${result.cursor ?? ""}`;
  }
  assert.equal(lines, 240);
  assert.equal(logs, `${base}?cursor=`);
  mock.verify();
});

void test("the schema query is the only SQL that is answered", async () => {
  const database = "00000000-0000-4000-a000-000000000000";
  const path = `/accounts/${alpha.id}/d1/database/${database}/query`;
  const fixed = MANIFEST.get("d1.schema.inspect").body?.fixed?.["sql"];
  for (const [sql, allowed] of [
    [fixed, true],
    ["SELECT * FROM artists", false],
    ["SELECT name FROM sqlite_schema; DROP TABLE works", false],
    ["SELECT a.* FROM sqlite_schema s JOIN artists a", false],
    ["DELETE FROM sqlite_schema", false],
    ["PRAGMA writable_schema = 1", false],
    ["SELECT name FROM sqlite_schema -- comment", false],
  ] as const) {
    const mock = new MockCloudflare();
    const send = new MockHttpPort(mock).send(
      request(mock, path, {
        method: "POST",
        headers: {
          authorization: mock.authorization("alpha-read"),
          "content-type": "application/json",
        },
        body: JSON.stringify({ sql }),
      }),
      mock.clock.deadline(5000),
    );
    // The database is unknown, so a query that passes the check ends in 404.
    if (allowed) assert.equal((await send).status, 404);
    else await assert.rejects(send, { rule: "unexpected_argument", location: "body.sql" });
  }
});

void test("a stored secret keeps its name and loses its value", async () => {
  const mock = new MockCloudflare();
  const path = `/accounts/${alpha.id}/workers/scripts/gallery-api/secrets`;
  const answer = await new MockHttpPort(mock).send(
    request(mock, path, {
      method: "PUT",
      headers: { ...request(mock, path).headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "NEW_KEY", type: "secret_text", text: "value-to-drop" }),
    }),
    mock.clock.deadline(5000),
  );
  assert.equal((await read(answer.body)).includes("value-to-drop"), false);
  assert.equal(JSON.stringify(mock.store.snapshot()).includes("value-to-drop"), false);
  assert.equal(JSON.stringify(mock.recorder.requests).includes("value-to-drop"), false);
  mock.verify();
});

void test("no route is hidden by another one", () => {
  for (const route of ROUTES) {
    const path = route.template.replaceAll(/\{[^}]*\}/gu, "x1");
    assert.equal(matchRoute(route.method, path)?.route.operation, route.operation);
  }
  assert.equal(new Set(ROUTES.map((route) => route.operation)).size, ROUTES.length);
});

void test("code goes up as a form, and nothing else does", async () => {
  const mock = new MockCloudflare();
  const port = new MockHttpPort(mock);
  const { signal } = new AbortController();
  const body = JSON.stringify({ metadata: { main_module: "a.js" }, modules: { "a.js": "x" } });
  const upload = `/accounts/${alpha.id}/workers/scripts/gallery-api/versions`;
  const settings = upload.replace("/versions", "/settings");
  for (const type of ["text/plain", "application/json"])
    for (const [method, path] of [
      ["POST", upload],
      ["PATCH", settings],
    ] as const) {
      const { headers } = request(mock, path);
      const sent = { method, body, headers: { ...headers, "content-type": type } };
      await assert.rejects(port.send(request(mock, path, sent), signal), /content-type/u);
    }
  assert.equal(mock.recorder.commits.length, 0);
});

void test("the shipped usage tool reads a shared account and an own one", async () => {
  const mock = new MockCloudflare();
  const directory = new MockDirectory(mock, "alpha", ["alpha-main"]);
  const clock = connectorClock(mock);
  const transport = new CloudflareTransport({
    ...{ manifest: MANIFEST, http: new MockHttpPort(mock), directory, clock },
    ...{ audit: new FixtureAudit(), random: mock.random },
    broker: new MockBroker(mock, "alpha-owner"),
    authorizer: {
      authorize: () =>
        Promise.resolve({
          ...{ allowed: true, reason: "fixture", policyRevision: "policy-1" },
          grantRevision: directory.revision,
        }),
    },
  });
  const usage = (isOwn: boolean) =>
    inspectUsage(
      {
        client: signalClient(transport, (id) =>
          MANIFEST.list().some(({ descriptor }) => descriptor.id === id),
        ),
        ...{ directory, clock, budget: new QueryBudget(5, 60_000) },
        ownsAccount: () => isOwn,
      },
      context,
      {
        scopeAlias: "alpha",
        window: { start: "2025-12-01T00:00:00.000Z", end: "2025-12-04T00:00:00.000Z" },
        metricKeys: ["workers_requests", "r2_storage"],
      },
    );
  const told = ({ data }: Awaited<ReturnType<typeof usage>>) => [
    data?.lines.map((one) => `${one.metric} ${one.attributedTo} ${String(one.quantity)}`).sort(),
    data?.hasUnassigned,
    data?.notReported,
  ];
  const own = Array.from({ length: 3 }, () => "r2_storage alpha 4");
  const requests = Array.from({ length: 3 }, () => "workers_requests alpha 120000");
  assert.deepEqual(told(await usage(true)), [[...own, ...requests], false, []]);
  // Half of the requests belong to a zone that is not granted, and storage to no zone.
  const share = Array.from({ length: 3 }, () => "workers_requests alpha-main 60000");
  const shared = await usage(false);
  assert.deepEqual(told(shared), [share, true, ["r2_storage"]]);
  assert.equal(shared.status, "partial");
  assert.deepEqual(findLeaks(shared, "alpha"), []);
  assert.doesNotMatch(JSON.stringify(shared), new RegExp(alpha.zones[1]?.id ?? "-"));
  mock.verify();
});
