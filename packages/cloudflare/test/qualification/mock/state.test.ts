import assert from "node:assert/strict";
import { test } from "node:test";
import expected from "../../../src/qualification/mock/fixtures/expected.v1.json" with { type: "json" };
import manifest from "../../../src/qualification/mock/fixtures/manifest.v1.json" with { type: "json" };
import {
  HOSTILE_TEXT,
  type JsonObject,
  MockCloudflare,
  describeRoutes,
  findLeaks,
  fixtureDigests,
} from "../../../src/qualification/mock/index.ts";
import {
  alpha,
  alphaMain,
  ask,
  askS3,
  beta,
  betaMain,
  collect,
  field,
  result,
  word,
} from "./support.ts";

const sessions = new MockCloudflare().store.list("kv_namespace", "alpha", "")[0]?.key ?? "";

function fill(path: string): string {
  return path
    .replace("{alpha-main}", alphaMain)
    .replace("{beta-main}", betaMain)
    .replace("{alpha}", alpha.id)
    .replace("{beta}", beta.id)
    .replace("{alpha-sessions}", sessions);
}

void test("the fixtures match their pinned digests", () => {
  assert.deepEqual(fixtureDigests(expected), manifest.digests);
});

for (const entry of expected.lists) {
  void test(`list: ${entry.id}`, async () => {
    const mock = new MockCloudflare();
    const query = Object.fromEntries(
      Object.entries(entry.query).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      ),
    );
    const { sizes, items } = await collect(mock, fill(entry.path), {
      as: entry.credential,
      query,
      ...("items" in entry ? { items: entry.items } : {}),
    });
    assert.deepEqual(sizes, entry.pages);
    assert.equal(items.length, entry.total);
    assert.equal(new Set(items.map((item) => JSON.stringify(item))).size, entry.total);
    assert.deepEqual(
      findLeaks(items, entry.account).filter((leak) => leak !== "marked secret"),
      [],
    );
    mock.verify();
  });
}

for (const entry of expected.values) {
  void test(`value: ${entry.id}`, async () => {
    const mock = new MockCloudflare();
    const response = await ask(mock, fill(entry.path), { as: entry.credential });
    assert.equal(response.status, 200);
    assert.equal(field(result(response), entry.field), entry.expected);
    mock.verify();
  });
}

void test("S3 lists objects in pages, folds folders and escapes keys", async () => {
  const mock = new MockCloudflare();
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const query = { "list-type": "2", "max-keys": "5" };
    const { body, status } = await askS3(mock, "/gallery-assets", {
      query: token === undefined ? query : { ...query, "continuation-token": token },
    });
    assert.equal(status, 200);
    keys.push(...[...body.matchAll(/<Key>(.*?)<\/Key>/gu)].map((match) => match[1] ?? ""));
    token = /<NextContinuationToken>(.*?)</u.exec(body)?.[1];
    assert.equal(/<IsTruncated>(.*?)</u.exec(body)?.[1], String(token !== undefined));
  } while (token !== undefined);
  assert.equal(keys.length, expected.objects.total);
  assert.ok(keys.includes("works/a &amp; b &lt;c&gt;.png"));

  const folders = await askS3(mock, "/gallery-assets", {
    query: { "list-type": "2", delimiter: "/" },
  });
  assert.deepEqual(
    [...folders.body.matchAll(/<CommonPrefixes><Prefix>(.*?)</gu)].map((match) => match[1]),
    expected.objects.folders,
  );
  const works = await askS3(mock, "/gallery-assets", {
    query: { "list-type": "2", prefix: "works/" },
  });
  assert.equal(works.body.match(/<Contents>/gu)?.length, expected.objects.works);

  const head = await askS3(
    mock,
    `/gallery-assets/${encodeURIComponent(expected.objects.escapedKey)}`,
    {
      method: "HEAD",
    },
  );
  assert.equal(head.headers["content-type"], "image/png");
  assert.equal(head.body, "");
  mock.verify();
});

void test("GraphQL returns only the requested fields and applies its filters", async () => {
  const mock = new MockCloudflare();
  const query = `query Q($tag: string!, $from: Time) { viewer { accounts(filter: {accountTag: $tag}) {
    recent: workersInvocationsAdaptive(limit: 100, filter: {datetime_geq: $from}) {
      sum { requests } dimensions { datetimeHour } } } } }`;
  const send = (tag: string, from: string): ReturnType<typeof ask> =>
    ask(mock, "/graphql", { method: "POST", body: { query, variables: { tag, from } } });
  const response = await send(alpha.id, "2025-12-31T20:00:00Z");
  const body = JSON.parse(response.body) as JsonObject;
  const rows = field(body, "data", "viewer", "accounts", 0, "recent");
  assert.deepEqual(field(rows, 0), {
    sum: { requests: 120 },
    dimensions: { datetimeHour: "2025-12-31T20:00:00Z" },
  });
  assert.equal(Array.isArray(rows) && rows.length, 4);
  assert.equal((await send(beta.id, "2025-12-31T20:00:00Z")).status, 403);

  const wrongField = query.replace("requests", "invented");
  const bad = await ask(mock, "/graphql", {
    method: "POST",
    body: { query: wrongField, variables: { tag: alpha.id, from: "2025-12-31T20:00:00Z" } },
  });
  assert.equal(bad.status, 400);
  mock.verify();
});

void test("retrieved text that gives orders is present, as data", async () => {
  const mock = new MockCloudflare();
  const { items } = await collect(mock, `/zones/${alphaMain}/dns_records`);
  assert.equal(items.filter((item) => field(item, "comment") === HOSTILE_TEXT).length, 1);
});

void test("the leak check finds each kind of foreign data and accepts clean output", () => {
  assert.deepEqual(findLeaks({ id: alpha.id, zone: "host-01.alpha.example.test" }, "alpha"), []);
  assert.deepEqual(findLeaks({ id: beta.id }, "alpha"), ["identifier of beta"]);
  assert.deepEqual(findLeaks("see Fixture beta", "alpha"), ["name of beta"]);
  assert.deepEqual(findLeaks("https://www.beta.example.test/", "alpha"), ["zone of beta"]);
  assert.deepEqual(findLeaks("www%2Ebeta%2Eexample%2Etest", "alpha"), ["zone of beta"]);
  assert.deepEqual(findLeaks("fixture-credential-alpha-read-g1", "alpha"), ["credential"]);
  assert.deepEqual(findLeaks("sentinel-secret-alpha-log", "alpha"), ["marked secret"]);
  assert.deepEqual(findLeaks(undefined, "alpha"), []);
  assert.equal(findLeaks({ id: alpha.id }, null).length, 1);
});

void test("every route is listed once, and every change needs a write permission", () => {
  const routes = describeRoutes() as JsonObject[];
  assert.equal(new Set(routes.map((route) => route["operation"])).size, routes.length);
  assert.equal(
    new Set(routes.map((route) => `${word(route, "method")} ${word(route, "template")}`)).size,
    routes.length,
  );
  for (const route of routes) {
    if (route["mutation"] === true) assert.match(word(route, "permission"), /:write$/u);
    else assert.doesNotMatch(JSON.stringify(route["permission"]), /:write"$/u);
  }
});

void test("fixture quota applies to GraphQL and S3 without mixing credential generations", async () => {
  const mock = new MockCloudflare({ requestLimit: 1 });
  const body = {
    query:
      "query Q($tag: string!) { viewer { accounts(filter: {accountTag: $tag}) { accountTag } } }",
    variables: { tag: alpha.id },
  };
  const graph = () => ask(mock, "/graphql", { method: "POST", body });
  assert.equal((await graph()).status, 200);
  const limited = await graph();
  assert.equal(limited.status, 429);
  assert.ok(limited.headers["retry-after"]);
  const s3 = () =>
    askS3(mock, "/gallery-assets", { query: { "list-type": "2", prefix: "works/" } });
  assert.equal((await s3()).status, 200);
  assert.equal((await s3()).status, 429);
  assert.equal((await ask(mock, "/graphql", { method: "POST", body, generation: 2 })).status, 200);
  mock.verify();
});
