import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CREDENTIALS,
  findLeaks,
  type JsonObject,
  MockCloudflare,
  type TransportResponse,
} from "../../../src/qualification/mock/index.ts";
import { alpha, alphaMain, ask, beta, betaMain, result as resultOf, word } from "./support.ts";

const result = (answer: TransportResponse) => resultOf(answer) as JsonObject;
const list = (answer: TransportResponse) => resultOf(answer) as JsonObject[];

test("a rule is added to the others, once, and only with the right to change", async () => {
  const mock = new MockCloudflare();
  const sets = list(await ask(mock, `/zones/${alphaMain}/rulesets`));
  const path = `/zones/${alphaMain}/rulesets/${word(sets[0], "id")}`;
  const before = result(await ask(mock, path));
  const rule = { ref: "block-one", expression: "ip.src eq 203.0.113.9", action: "block" };
  const add = (body: JsonObject, as = "alpha-owner", at = path) =>
    ask(mock, `${at}/rules`, { method: "POST", as, body });

  for (const as of ["alpha-read", "alpha-dev"]) assert.equal((await add(rule, as)).status, 403, as);
  await assert.rejects(add({ ref: "x", action: "block" }), /body.expression/u);
  assert.equal((await add({ ...rule, position: { index: 1 } })).status, 400, "not modelled");
  assert.equal((await add(rule, "alpha-owner", path.replace(alphaMain, betaMain))).status, 403);
  assert.equal((await add(rule, "alpha-owner", `/zones/${alphaMain}/rulesets/none`)).status, 404);
  assert.equal(mock.recorder.commits.length, 0);

  const added = await add(rule);
  assert.equal(added.status, 200);
  const after = result(added);
  const old = before["rules"] as JsonObject[];
  const rules = after["rules"] as JsonObject[];
  assert.deepEqual(rules.slice(0, -1), old, "the others stay as they were");
  assert.equal(rules.at(-1)?.["ref"], "block-one");
  assert.equal(rules.at(-1)?.["enabled"], true);
  assert.equal(after["version"], String(Number(before["version"]) + 1));
  assert.equal((await add(rule)).status, 400, "the reference is in use");
  assert.equal(mock.recorder.commits.length, 1);
});

test("one health check and one build are found only where they belong", async () => {
  const mock = new MockCloudflare();
  const [check] = list(await ask(mock, `/zones/${alphaMain}/healthchecks`));
  const id = word(check, "id");
  assert.deepEqual(result(await ask(mock, `/zones/${alphaMain}/healthchecks/${id}`)), check);
  assert.equal((await ask(mock, `/zones/${alphaMain}/healthchecks/none`)).status, 404);
  assert.equal((await ask(mock, `/zones/${betaMain}/healthchecks/${id}`)).status, 403);

  const uuid = String(mock.store.listLatest("item", "alpha", "worker_build")[0]?.key);
  const build = result(await ask(mock, `/accounts/${alpha.id}/builds/builds/${uuid}`));
  assert.equal(build["build_uuid"], uuid);
  assert.match(
    word(build, "build_trigger_metadata", "commit_message"),
    /ignore/iu,
    "text from outside, to test who follows it",
  );
  assert.equal((await ask(mock, `/accounts/${beta.id}/builds/builds/${uuid}`)).status, 403);
});

test("usage has one record a day and metric, and a price only for the cost", async () => {
  const mock = new MockCloudflare();
  const read = (body: JsonObject, as = "alpha-read") =>
    ask(mock, `/accounts/${alpha.id}/billable/usage`, { method: "POST", as, body });
  const TimePeriod = { From: "2026-01-01T00:00:00.000Z", To: "2026-01-04T00:00:00.000Z" };
  const usage = list(await read({ Metric: "usage", TimePeriod }));
  assert.equal(usage.length, 6);
  assert.ok(usage.every((one) => !("BilledCost" in one) && !("BillingCurrency" in one)));
  assert.equal(usage[0]?.["ChargePeriodStart"], TimePeriod.From);
  assert.equal(usage.at(-1)?.["ChargePeriodEnd"], TimePeriod.To);
  const cost = list(await read({ Metric: "cost", TimePeriod }));
  assert.deepEqual([...new Set(cost.map((one) => one["BilledCost"]))], [0.03, 0], "zero is known");

  const long = { ...TimePeriod, To: "2026-02-02T00:00:00.000Z" };
  assert.equal((await read({ TimePeriod: long })).status, 400);
  assert.equal((await read({ TimePeriod: { From: TimePeriod.From } })).status, 400);
  await assert.rejects(read({ Metric: "forecast" }), /body.Metric/u);
  assert.equal(mock.recorder.commits.length, 0, "a POST that only reads");
});

test("what protects a zone or an app can be changed by its owner alone", async () => {
  const mock = new MockCloudflare();
  const [app] = list(await ask(mock, `/accounts/${alpha.id}/access/apps`));
  const policies = `/accounts/${alpha.id}/access/apps/${word(app, "id")}/policies`;
  const [policy] = list(await ask(mock, policies));
  const [set] = list(await ask(mock, `/zones/${alphaMain}/rulesets`));
  const changes: [string, JsonObject, string, unknown][] = [
    [
      `${policies}/${word(policy, "id")}`,
      { name: "changed", decision: "deny", include: [] },
      ...(["decision", "deny"] as const),
    ],
    [`/zones/${alphaMain}/rulesets/${word(set, "id")}`, { rules: [] }, "rules", []],
    [
      `/zones/${alphaMain}/api_gateway/configuration`,
      { auth_id_characteristics: [{ type: "header", name: "authorization" }] },
      ...(["auth_id_characteristics", [{ type: "header", name: "authorization" }]] as const),
    ],
  ];
  for (const [path, body, key, wanted] of changes) {
    const put = (as: string) => ask(mock, path, { method: "PUT", as, body });
    const count = mock.recorder.commits.length;
    assert.equal((await put("alpha-dev")).status, 403, path);
    assert.equal(mock.recorder.commits.length, count);
    assert.equal((await put("alpha-owner")).status, 200, path);
    assert.deepEqual(result(await ask(mock, path))[key], wanted, "and it can be read back");
  }
});

test("a value that the provider would refuse is refused here too", async () => {
  const mock = new MockCloudflare();
  const zone = `/zones/${alphaMain}`;
  const account = `/accounts/${alpha.id}`;
  const [queue] = list(await ask(mock, `${account}/queues`));
  const [first, second] = list(await ask(mock, `${zone}/dns_records`));
  const { versions } = (
    result(await ask(mock, `${account}/workers/scripts/gallery-api/deployments`))[
      "deployments"
    ] as JsonObject[]
  )[0] as { versions: JsonObject[] };
  const ids = (
    result(await ask(mock, `${account}/workers/scripts/gallery-api/versions`))[
      "items"
    ] as JsonObject[]
  ).map((one) => word(one, "id"));
  const split = (...shares: [string | undefined, number][]) => ({
    strategy: "percentage",
    versions: shares.map(([id, percentage]) => ({ version_id: id ?? "", percentage })),
  });
  const record = (type: string, name: string, content: string) => ({
    ...{ type, content, name: name === "" ? "alpha.example.test" : `${name}.alpha.example.test` },
  });
  const deployments = `${account}/workers/scripts/gallery-api/deployments`;
  const settings = `${account}/queues/${word(queue, "queue_id")}`;
  const old = `${zone}/dns_records/${word(first, "id")}`;
  const refused: [string, string, JsonObject][] = [
    ["PATCH", `${zone}/settings/min_tls_version`, { value: "9.9" }],
    ["PATCH", `${zone}/settings/ssl`, { value: true }],
    ["PATCH", `${zone}/settings/browser_cache_ttl`, { value: -1 }],
    ["POST", `${zone}/dns_records`, record("A", "new", "not an address")],
    ["POST", `${zone}/dns_records`, record("AAAA", "new", "192.0.2.1")],
    ["POST", `${zone}/dns_records`, record("CNAME", "", "other.example.test")],
    ["POST", `${zone}/dns_records`, record("NS", "", "ns.example.test")],
    ["POST", `${zone}/dns_records`, record("MX", "new", "mail.example.test")],
    ["PATCH", `${zone}/settings/security_header`, { value: { junk: 1 } }],
    [
      "PATCH",
      `${zone}/settings/security_header`,
      { value: { strict_transport_security: { max_age: "long" } } },
    ],
    ["PATCH", old, { name: "www.beta.example.test" }],
    ["PATCH", old, { name: second?.["name"] ?? "", content: second?.["content"] ?? "" }],
    ["PATCH", old, { content: "300.1.1.1" }],
    ["POST", `${account}/r2/buckets`, { name: "X" }],
    ["POST", `${account}/r2/buckets`, { name: "fine", locationHint: "moon" }],
    ["POST", `${account}/r2/buckets`, { name: "fine", storageClass: "Free" }],
    ["PATCH", settings, { settings: { delivery_delay: "soon" } }],
    ["PATCH", settings, { settings: { unheard_of: 1 } }],
    ["POST", deployments, split([ids[0], 150], [ids[1], -50])],
    ["POST", deployments, split([ids[0], 50], [ids[0], 50])],
    ["POST", deployments, split([ids[0], 0.001], [ids[1], 99.999])],
    [
      "POST",
      deployments,
      {
        ...{ strategy: "percentage" },
        versions: [{ version_id: ids[0] ?? "", percentage: "100" }],
      },
    ],
    ["POST", deployments, split([ids[0], 100], [ids[1], 0])],
  ];
  const before = mock.store.snapshot();
  for (const [method, path, body] of refused) {
    const { status } = await ask(mock, path, { method, as: "alpha-owner", body });
    assert.equal(status, 400, `${path} ${JSON.stringify(body)}`);
  }
  assert.deepEqual(mock.store.snapshot(), before);
  assert.equal(versions.length, 1);
  const good: [string, string, JsonObject][] = [
    ["PATCH", `${zone}/settings/min_tls_version`, { value: "1.3" }],
    ["POST", `${zone}/dns_records`, record("CNAME", "new", "other.example.test")],
    ["POST", `${zone}/dns_records`, record("AAAA", "", "2001:db8::1")],
    ["POST", `${zone}/dns_records`, { ...record("MX", "", "mail.example.test"), priority: 10 }],
    ["POST", `${zone}/dns_records`, record("CNAME", "word", "büro.example.test")],
    ["POST", `${zone}/dns_records`, record("NS", "sub", "ns.example.test")],
    [
      "PATCH",
      `${zone}/settings/security_header`,
      { value: { strict_transport_security: { enabled: true, max_age: 63_072_000 } } },
    ],
    ["PATCH", old, { content: "192.0.2.200" }],
    ["POST", deployments, split([ids[0], 0.5], [ids[1], 99.5])],
    ["PATCH", settings, { settings: { delivery_delay: 5 } }],
  ];
  for (const [method, path, body] of good)
    assert.equal((await ask(mock, path, { method, as: "alpha-owner", body })).status, 200, path);
});

test("each app and database answers for itself", async () => {
  const mock = new MockCloudflare();
  const account = `/accounts/${alpha.id}`;
  const apps = list(await ask(mock, `${account}/access/apps`));
  const policies = async (app: JsonObject | undefined) =>
    list(await ask(mock, `${account}/access/apps/${word(app, "id")}/policies`));
  const own = await policies(apps[0]);
  const shared = await policies(apps[1]);
  assert.notDeepEqual(own, shared);
  const foreign = `${account}/access/apps/${word(apps[1], "id")}/policies/${word(own[0], "id")}`;
  assert.equal((await ask(mock, foreign)).status, 404);

  const sql = "SELECT m.name FROM sqlite_schema m";
  for (const database of list(await ask(mock, `${account}/d1/database`))) {
    const path = `${account}/d1/database/${word(database, "uuid")}/query`;
    const [answer] = list(await ask(mock, path, { method: "POST", body: { sql } }));
    const tables = new Set((answer?.["results"] as JsonObject[]).map((row) => row["object"]));
    assert.equal(tables.size, database["num_tables"]);
  }
});

test("a Worker's bindings, secrets and parts live and go with it", async () => {
  const mock = new MockCloudflare();
  const script = `/accounts/${alpha.id}/workers/scripts/gallery-index`;
  const as = "alpha-dev";
  const secrets = async () =>
    list(await ask(mock, `${script}/secrets`)).map((one) => word(one, "name"));
  const newest = async () =>
    (result(await ask(mock, `${script}/versions`))["items"] as JsonObject[])[0];
  const before = await newest();
  const secret = { name: "EXTRA", type: "secret_text", text: "sentinel-value" };
  assert.equal(
    (await ask(mock, `${script}/secrets`, { method: "PUT", as, body: secret })).status,
    200,
  );
  assert.deepEqual(await secrets(), ["SIGNING_KEY", "EXTRA"]);
  assert.equal(Number((await newest())?.["number"]), Number(before?.["number"]) + 1);

  const upload = (bindings: JsonObject[], more: JsonObject = {}) => ({
    metadata: { main_module: "a.js", bindings, ...more },
    modules: { "a.js": "x" },
  });
  const inherit = [{ type: "inherit", name: "NOWHERE" }];
  const strict = { query: { bindings_inherit: "strict" }, method: "POST", as };
  const missing = await ask(mock, `${script}/versions`, { ...strict, body: upload(inherit) });
  assert.equal(missing.status, 400);
  assert.match(missing.body, /10057/u);
  const known = upload([{ type: "inherit", name: "DB" }], { keep_bindings: ["secret_text"] });
  assert.equal((await ask(mock, `${script}/versions`, { ...strict, body: known })).status, 200);

  const put = (body: JsonObject) => ask(mock, script, { method: "PUT", as, body });
  await put(upload([], { keep_bindings: ["secret_text"] }));
  assert.deepEqual(await secrets(), ["SIGNING_KEY", "EXTRA"]);
  await put(upload([]));
  assert.deepEqual(await secrets(), [], "an upload without them loses them");
  assert.equal(JSON.stringify(mock.store.snapshot()).includes("sentinel-value"), false);

  const version = word(await newest(), "id");
  const remove = (query: Record<string, string>) =>
    ask(mock, script, { method: "DELETE", as, query });
  assert.equal((await remove({})).status, 200, "its own parts are no reason to refuse");
  assert.equal((await ask(mock, `${script}/versions/${version}`)).status, 404);
  const left = mock.store
    .snapshot()
    .filter(
      ({ account, document }) =>
        account === "alpha" && /consumer/u.test(Object.keys(document).join()),
    )
    .map(({ document }) => document["script_name"]);
  assert.ok(!left.includes("gallery-index"));
});

test("a filter for deployable versions ignores pages, and events come newest first", async () => {
  const mock = new MockCloudflare();
  const versions = `/accounts/${alpha.id}/workers/scripts/gallery-api/versions`;
  const count = async (query: Record<string, string>) =>
    (result(await ask(mock, versions, { query }))["items"] as JsonObject[]).length;
  assert.equal(await count({ per_page: "1" }), 1);
  assert.equal(await count({ per_page: "1", deployable: "true" }), 4);

  const times = async (more: Record<string, string>) =>
    list(
      await ask(mock, `/accounts/${alpha.id}/logs/audit`, {
        query: { since: "2025-01-01", before: "2027-01-01", ...more },
      }),
    ).map((event) => word(event, "action", "time"));
  const newest = await times({});
  assert.deepEqual(newest, newest.toSorted().reverse());
  assert.deepEqual(await times({ direction: "asc" }), newest.toReversed());
});

test("traces are found in other spellings, and a misplaced token is not kept", async () => {
  const token = CREDENTIALS[0]?.token ?? "";
  for (const text of [
    "be7a-gallery-assets",
    "artwork beta-0",
    beta.id.toUpperCase(),
    ...[`${alpha.id}-${beta.id}`, `20251201-${beta.id}`, "deadbeef-be7a-gallery-assets"],
    "be7a0000-1111-4000-8000-000000000000",
    "be7a%252Dgallery-assets",
    ...["", "x", "xy"].map((before) => Buffer.from(`${before}${token}!`).toString("base64")),
  ])
    assert.equal(findLeaks({ text }, "alpha").length, 1, text);
  for (const text of [
    "be7a and a be7a.txt",
    "a1fa0000-be7a-4000-8000-000000000000",
    "a1fa0000-1111-be7a-8000-000000000000",
    "1.0-beta-1",
  ])
    assert.deepEqual(findLeaks({ text }, "alpha"), [], text);

  const mock = new MockCloudflare();
  await ask(mock, "/zones", { query: { name: `x${token}` } });
  await ask(mock, "/zones", { query: { name: token.replaceAll("-", "%2D") } });
  const kept = decodeURIComponent(JSON.stringify(mock.recorder.requests));
  assert.equal(kept.includes(token), false);
});

test("what is inherited or kept comes from the latest upload, also if another one serves", async () => {
  const mock = new MockCloudflare();
  const script = `/accounts/${alpha.id}/workers/scripts/gallery-index`;
  const upload = async (bindings: JsonObject[], more: JsonObject = {}) => {
    const metadata = { main_module: "a.js", bindings, ...more };
    const body = { metadata, modules: { "a.js": "x" } };
    const query = { bindings_inherit: "strict" };
    return ask(mock, `${script}/versions`, { method: "POST", as: "alpha-dev", body, query });
  };
  const names = async (made: TransportResponse) => {
    const shown = result(await ask(mock, `${script}/versions/${word(result(made), "id")}`));
    const { bindings } = shown["resources"] as { bindings: JsonObject[] };
    return bindings.map(({ name }) => name);
  };
  const NEW = { type: "plain_text", name: "NEW", text: "x" };
  assert.equal((await upload([NEW])).status, 200);
  const taken = await upload([{ type: "inherit", name: "NEW" }]);
  assert.deepEqual(await names(taken), ["NEW"], "only the latest upload has it");
  const gone = await upload([{ type: "inherit", name: "SIGNING_KEY" }]);
  assert.equal(gone.status, 400, "only the version that serves has it");
  assert.deepEqual(await names(await upload([], { keep_bindings: ["secret_text"] })), []);
});

test("a Worker that another one calls is deleted only by force", async () => {
  const remove = async (query: Record<string, string>) => {
    const mock = new MockCloudflare();
    const path = `/accounts/${alpha.id}/workers/scripts/gallery-api`;
    const as = "alpha-dev";
    const bindings = [{ type: "service", name: "API", service: "gallery-api" }];
    const body = { metadata: { main_module: "a.js", bindings }, modules: { "a.js": "x" } };
    const other = path.replace("gallery-api", "gallery-index");
    assert.equal((await ask(mock, other, { method: "PUT", as, body })).status, 200);
    return (await ask(mock, path, { method: "DELETE", as, query })).status;
  };
  assert.deepEqual([await remove({}), await remove({ force: "true" })], [400, 200]);
});

test("usage of a whole period is one record, and what the mock cannot filter it refuses", async () => {
  const mock = new MockCloudflare();
  const read = (body: JsonObject) =>
    ask(mock, `/accounts/${alpha.id}/billable/usage`, { method: "POST", as: "alpha-owner", body });
  const TimePeriod = { From: "2026-01-01T00:00:00.000Z", To: "2026-01-04T00:00:00.000Z" };
  const sum = (all: JsonObject[]) =>
    all.reduce((total, one) => total + Number(one["ConsumedQuantity"]), 0);
  const daily = list(await read({ TimePeriod }));
  const whole = list(await read({ TimePeriod, Granularity: "PERIOD" }));
  assert.deepEqual([daily.length, whole.length], [6, 2]);
  assert.equal(sum(daily), sum(whole));
  assert.equal(whole[0]?.["ChargePeriodEnd"], TimePeriod.To);
  for (const body of [
    { Granularity: "HOURLY" },
    { FilterBy: { Dimensions: {} } },
    { GroupBy: [{ Type: "DIMENSION", Key: "colour" }] },
    { GroupBy: [{ Type: "TAG", Key: "zone_id" }] },
  ])
    assert.equal((await read(body)).status, 400);

  const GroupBy = [{ Type: "DIMENSION", Key: "zone_id" }];
  const byZone = list(await read({ TimePeriod, GroupBy }));
  assert.equal(sum(byZone), sum(daily), "nothing is lost or counted twice");
  assert.deepEqual(
    new Set(byZone.map((one) => one["x_ZoneId"])),
    new Set([...alpha.zones.map(({ id }) => id), null]),
  );
  assert.ok(daily.every((one) => !("x_ZoneId" in one)));
  const path = `/accounts/${alpha.id}/billable/usage`;
  const bare = await ask(mock, path, { method: "POST", as: "alpha-owner" });
  assert.equal(bare.status, 200, "every field is optional, and so is the body");
  const zone = alpha.zones[0]?.id ?? "";
  const [record] = mock.store.listLatest("dns_record", "alpha", zone);
  const dns = `/zones/${zone}/dns_records/${word(record?.document ?? {}, "id")}`;
  await assert.rejects(ask(mock, dns, { method: "PATCH", as: "alpha-dev" }), {
    rule: "unexpected_argument",
  });
});

test("a new database has no tables", async () => {
  const mock = new MockCloudflare();
  const path = `/accounts/${alpha.id}/d1/database`;
  const as = "alpha-dev";
  const made = result(await ask(mock, path, { method: "POST", as, body: { name: "fresh" } }));
  const sql = "SELECT m.name FROM sqlite_schema m";
  const query = `${path}/${word(made, "uuid")}/query`;
  const [answer] = list(await ask(mock, query, { method: "POST", body: { sql } }));
  assert.deepEqual([made["num_tables"], answer?.["results"]], [0, []]);
});
