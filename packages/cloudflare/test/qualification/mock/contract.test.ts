import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FakeClock,
  type Json,
  MockCloudflare,
  MockViolation,
  ScriptedTransport,
  asFetch,
  findLeaks,
  seededRandom,
} from "../../../src/qualification/mock/index.ts";
import {
  type Ask,
  word,
  alpha,
  alphaMain,
  ask,
  askS3,
  beta,
  betaMain,
  collect,
  field,
  parse,
  result,
  zoneId,
} from "./support.ts";

const DNS = `/zones/${alphaMain}/dns_records`;
const SCRIPTS = `/accounts/${alpha.id}/workers/scripts`;
const upload: Json = {
  metadata: { main_module: "worker.js", compatibility_date: "2026-01-01" },
  modules: { "worker.js": "export default {}" },
};

const broken: readonly (readonly [string, string, Ask, string])[] = [
  ["an unknown path", "/accounts", { method: "POST", body: {} }, "path"],
  ["an unknown method", DNS, { method: "OPTIONS" }, "path"],
  [
    "raw SQL",
    `/accounts/${alpha.id}/d1/database/x/query`,
    { method: "POST", body: { sql: "SELECT * FROM artists" } },
    "body.sql",
  ],
  ["an encoded climb", `/accounts/${alpha.id}/workers/scripts/%2e%2e/settings`, {}, "path"],
  ["an encoded slash", `/zones/${alphaMain}/settings/ssl%2Fx`, {}, "path"],
  ["an unknown query name", DNS, { query: { limit: "5" } }, "query.limit"],
  ["a page size that is not a number", DNS, { query: { per_page: "all" } }, "query.per_page"],
  ["a body on a read", DNS, { body: {} }, "body"],
  ["a missing body", DNS, { method: "POST", as: "alpha-dev" }, "body"],
  [
    "a missing property",
    DNS,
    { method: "POST", as: "alpha-dev", body: { type: "A", name: "a" } },
    "body.content",
  ],
  [
    "an unknown property",
    DNS,
    { method: "POST", as: "alpha-dev", body: { type: "A", name: "a", content: "b", tag: 1 } },
    "body.tag",
  ],
  [
    "an unknown record type",
    DNS,
    { method: "POST", as: "alpha-dev", body: { type: "Z", name: "a", content: "b" } },
    "body.type",
  ],
];
for (const [name, path, options, location] of broken) {
  void test(`contract: refuses ${name}`, async () => {
    const mock = new MockCloudflare();
    const before = mock.store.snapshot();
    await assert.rejects(ask(mock, path, options), (error: unknown) => {
      assert.ok(error instanceof MockViolation);
      assert.equal(error.location, location);
      return true;
    });
    assert.deepEqual(mock.store.snapshot(), before);
    assert.throws(() => {
      mock.verify();
    });
  });
}

void test("scope: each credential reaches only what it was granted", async () => {
  const mock = new MockCloudflare();
  const cases: readonly (readonly [string, string, number])[] = [
    ["alpha-read", DNS, 200],
    ["alpha-dev", DNS, 200],
    ["alpha-narrow", DNS, 403],
    ["alpha-narrow", SCRIPTS, 200],
    ["alpha-expired", DNS, 401],
    ["alpha-disabled", DNS, 401],
    ["beta-read", DNS, 403],
    ["beta-dev", SCRIPTS, 403],
    ["alpha-read", `/zones/${betaMain}/dns_records`, 403],
    ["alpha-read", `/accounts/${beta.id}/workers/scripts`, 403],
    ["alpha-read", `/zones/${zoneId("alpha", "alpha-second")}/dns_records`, 403],
  ];
  for (const [as, path, status] of cases) {
    const response = await ask(mock, path, { as });
    assert.equal(response.status, status, `${as} ${path}`);
    if (status !== 200) assert.deepEqual(findLeaks(response.body, null), []);
  }
  mock.verify();
});

void test("scope: a read credential changes nothing on any route that writes", async () => {
  const mock = new MockCloudflare();
  const before = mock.store.snapshot();
  const send: readonly (readonly [string, string, Json | undefined])[] = [
    ["POST", DNS, { type: "A", name: "x.alpha.example.test", content: "192.0.2.9" }],
    ["PUT", `${SCRIPTS}/new`, upload],
    ["DELETE", `${SCRIPTS}/gallery-api`, undefined],
    ["POST", `/accounts/${alpha.id}/r2/buckets`, { name: "new-bucket" }],
    ["POST", `/accounts/${alpha.id}/queues`, { queue_name: "new" }],
  ];
  for (const [method, path, body] of send) {
    const response = await ask(mock, path, { method, ...(body === undefined ? {} : { body }) });
    assert.equal(response.status, 403);
  }
  assert.deepEqual(mock.store.snapshot(), before);
  assert.equal(mock.recorder.commits.length, 0);
});

void test("credentials: generations are revoked one at a time", async () => {
  const mock = new MockCloudflare();
  mock.revoke("alpha-read", 1);
  assert.equal((await ask(mock, DNS, { generation: 1 })).status, 401);
  assert.equal((await ask(mock, DNS, { generation: 2 })).status, 200);
  assert.deepEqual(
    mock.recorder.requests.map((entry) => entry.credential),
    [
      { alias: "alpha-read", generation: 1 },
      { alias: "alpha-read", generation: 2 },
    ],
  );
});

void test("credentials: each kind of token has its own verification endpoint", async () => {
  const mock = new MockCloudflare();
  const account = `/accounts/${alpha.id}/tokens/verify`;
  const user = "/user/tokens/verify";
  assert.equal((await ask(mock, account)).status, 200);
  assert.equal((await ask(mock, user)).status, 401);
  assert.equal((await ask(mock, user, { as: "alpha-user" })).status, 200);
  assert.equal((await ask(mock, account, { as: "alpha-user" })).status, 401);
  assert.equal((await ask(mock, account, { as: "beta-read" })).status, 401);
});

void test("the record keeps aliases and digests, and no credential or payload", async () => {
  const mock = new MockCloudflare();
  const body = { type: "TXT", name: "t.alpha.example.test", content: "private words" };
  await ask(mock, DNS, { method: "POST", as: "alpha-dev", body });
  const record = JSON.stringify(mock.recorder.requests);
  assert.deepEqual(findLeaks(record, "alpha"), []);
  assert.doesNotMatch(record, /private words|Bearer/u);
  assert.match(record, /"bodyDigest":"sha256:[0-9a-f]{64}"/u);
});

void test("two accounts at once never see each other", async () => {
  const mock = new MockCloudflare();
  const both = await Promise.all(
    (["alpha", "beta"] as const).map(async (owner) => {
      const account = owner === "alpha" ? alpha : beta;
      const zone = owner === "alpha" ? alphaMain : betaMain;
      const as = `${owner}-read`;
      const outputs = [];
      for (const path of [
        `/zones/${zone}/dns_records`,
        `/accounts/${account.id}/workers/scripts/gallery-api/deployments`,
        `/accounts/${account.id}/d1/database`,
        `/accounts/${account.id}/queues`,
        `/accounts/${account.id}/pages/projects`,
        "/zones",
        "/accounts",
      ]) {
        outputs.push((await ask(mock, path, { as })).body);
      }
      return outputs;
    }),
  );
  assert.deepEqual(findLeaks(both[0], "alpha"), ["marked secret"]);
  assert.deepEqual(findLeaks(both[1], "beta"), ["marked secret"]);
});

void test("a cursor works only for the list, filter and account that made it", async () => {
  const mock = new MockCloudflare();
  const [first] = mock.store.list("kv_namespace", "alpha", "");
  const path = `/accounts/${alpha.id}/storage/kv/namespaces/${first?.key ?? ""}/keys`;
  const cursor = word(parse(await ask(mock, path)), "result_info", "cursor");
  assert.equal((await ask(mock, path, { query: { cursor } })).status, 200);
  assert.equal((await ask(mock, path, { query: { cursor, prefix: "s" } })).status, 400);
  assert.equal((await ask(mock, path, { query: { cursor: "invented" } })).status, 400);
  const buckets = `/accounts/${alpha.id}/r2/buckets`;
  assert.equal((await ask(mock, buckets, { query: { cursor } })).status, 400);
});

void test("writes appear to reads only after their delay, and only once", async () => {
  const mock = new MockCloudflare({ visibilityDelay: { dns_record: 5000 }, latency: 0 });
  const body = { type: "A", name: "late.alpha.example.test", content: "192.0.2.77" };
  const made = result(await ask(mock, DNS, { method: "POST", as: "alpha-dev", body }));
  const path = `${DNS}/${word(made, "id")}`;
  assert.equal((await ask(mock, path)).status, 404);
  await mock.clock.sleep(4999);
  assert.equal((await ask(mock, path)).status, 404);
  await mock.clock.sleep(1);
  assert.equal((await ask(mock, path)).status, 200);
  // The store refuses a duplicate even while reads cannot see the first record yet.
  const again = await ask(mock, DNS, { method: "POST", as: "alpha-dev", body });
  assert.equal(field(parse(again), "errors", 0, "code"), 81058);
});

void test("kinds that are strongly consistent cannot be delayed", () => {
  assert.throws(() => new MockCloudflare({ visibilityDelay: { r2_object: 1 } }), RangeError);
});

void test("the request budget blocks the credential until its window ends", async () => {
  const mock = new MockCloudflare({ requestLimit: 3, latency: 0 });
  for (let index = 0; index < 3; index += 1) {
    assert.equal((await ask(mock, SCRIPTS)).status, 200);
  }
  const blocked = await ask(mock, SCRIPTS);
  assert.deepEqual([blocked.status, blocked.headers["retry-after"]], [429, "300"]);
  assert.equal((await ask(mock, SCRIPTS, { as: "alpha-dev" })).status, 200);
  await mock.clock.sleep(300_000);
  assert.equal((await ask(mock, SCRIPTS)).status, 200);
});

void test("a Worker is uploaded, deployed and rolled back, and refuses what the docs forbid", async () => {
  const mock = new MockCloudflare();
  const script = `${SCRIPTS}/gallery-api`;
  const dev = { method: "POST", as: "alpha-dev" };
  const ids = async (name: string): Promise<string[]> =>
    (await collect(mock, `${SCRIPTS}/${name}/versions`, { items: "items" })).items.map((item) =>
      word(item, "id"),
    );
  const active = async (): Promise<Json> =>
    field(
      result(await ask(mock, `${script}/deployments`)),
      "deployments",
      0,
      "versions",
      0,
      "version_id",
    );
  const deploy = (name: string, versions: Json): ReturnType<typeof ask> =>
    ask(mock, `${SCRIPTS}/${name}/deployments`, {
      ...dev,
      body: { strategy: "percentage", versions },
    });

  const old = await active();
  const made = field(result(await ask(mock, `${script}/versions`, { ...dev, body: upload })), "id");
  assert.equal(await active(), old, "an upload does not deploy");
  assert.equal((await deploy("gallery-api", [{ version_id: made, percentage: 100 }])).status, 200);
  assert.equal(await active(), made);
  assert.equal((await deploy("gallery-api", [{ version_id: old, percentage: 100 }])).status, 200);
  assert.equal(await active(), old);

  const [, , , , first] = await ids("gallery-api");
  const stateful = await ids("gallery-stateful");
  const refused: readonly (readonly [string, Json])[] = [
    ["gallery-api", [{ version_id: first ?? "", percentage: 100 }]],
    ["gallery-api", [{ version_id: old, percentage: 60 }]],
    ["gallery-api", [{ version_id: stateful[0] ?? "", percentage: 100 }]],
    ["gallery-stateful", [{ version_id: stateful[2] ?? "", percentage: 100 }]],
  ];
  for (const [name, versions] of refused) {
    assert.equal((await deploy(name, versions)).status, 400);
  }
  assert.equal(await active(), old);
  mock.verify();
});

void test("a D1 restore returns the bookmark that undoes it, and old bookmarks expire", async () => {
  const mock = new MockCloudflare();
  const id = mock.store.list("d1_database", "alpha", "")[0]?.key ?? "";
  const path = `/accounts/${alpha.id}/d1/database/${id}/time_travel`;
  const current = async (timestamp?: string): Promise<string> =>
    word(
      result(
        await ask(
          mock,
          `${path}/bookmark`,
          timestamp === undefined ? {} : { query: { timestamp } },
        ),
      ),
      "bookmark",
    );
  const restore = (bookmark: string): ReturnType<typeof ask> =>
    ask(mock, `${path}/restore`, { method: "POST", as: "alpha-dev", query: { bookmark } });
  const now = await current();
  const past = await current("2025-12-31T09:00:00Z");
  assert.ok(past < now);
  const restored = result(await restore(past));
  assert.equal(field(restored, "previous_bookmark"), now);
  assert.equal(await current(), field(restored, "bookmark"));
  await mock.clock.sleep(31 * 24 * 3_600_000);
  assert.equal((await restore(past)).status, 400);
});

void test("the same seed repeats a run exactly", async () => {
  const run = async (): Promise<string> => {
    const mock = new MockCloudflare({ seed: 7 });
    await ask(mock, DNS, {
      method: "POST",
      as: "alpha-dev",
      body: { type: "A", name: "r.alpha.example.test", content: "192.0.2.3" },
    });
    return JSON.stringify([mock.recorder.requests, mock.store.snapshot(), mock.random()]);
  };
  assert.equal(await run(), await run());
});

void test("the clock runs parallel waits together and in order", async () => {
  const clock = new FakeClock();
  const order: number[] = [];
  await Promise.all(
    [300, 100, 200].map(async (wait) => {
      await clock.sleep(wait);
      order.push(wait);
    }),
  );
  assert.deepEqual([order, clock.now()], [[100, 200, 300], 300]);

  const manual = new FakeClock({ automatic: false });
  let done = false;
  void manual.sleep(10).then(() => {
    done = true;
  });
  await manual.advance(9);
  assert.equal(done, false);
  await manual.advance(1);
  assert.equal(done, true);
  await assert.rejects(manual.sleep(-1), RangeError);
  await assert.rejects(manual.advance(Number.NaN), RangeError);
});

void test("random values are repeatable and within range", () => {
  const [a, b] = [seededRandom(3), seededRandom(3)];
  const values = Array.from({ length: 2000 }, () => a());
  assert.deepEqual(
    values,
    Array.from({ length: 2000 }, () => b()),
  );
  assert.ok(values.every((value) => value >= 0 && value < 1));
  assert.equal(new Set(values).size, 2000);
});

void test("fetch reaches the mock and nothing else", async () => {
  const mock = new MockCloudflare();
  const fetch = asFetch(mock);
  const headers = { authorization: mock.authorization("alpha-dev") };
  const base = "https://api.cloudflare.com/client/v4";
  const response = await fetch(`${base}${DNS}?per_page=5`, { headers });
  assert.equal(field((await response.json()) as Json, "result_info", "count"), 5);

  const form = new FormData();
  form.set("metadata", JSON.stringify({ main_module: "worker.js" }));
  form.set("worker.js", new Blob(["export default {}"]), "worker.js");
  const put = await fetch(`${base}${SCRIPTS}/uploaded`, { method: "PUT", headers, body: form });
  assert.equal(put.status, 200);
  const settings = `${base}${SCRIPTS}/uploaded/settings`;
  const change = new FormData();
  change.set("settings", JSON.stringify({ compatibility_date: "2026-01-01" }));
  const patched = await fetch(settings, { method: "PATCH", headers, body: change });
  assert.equal(patched.status, 200);
  const bare = { method: "PATCH", headers, body: JSON.stringify({ settings: {} }) };
  await assert.rejects(fetch(settings, bare), MockViolation);
  const head = await fetch(
    `https://${alpha.id}.r2.cloudflarestorage.com/gallery-assets/works/000.png`,
    {
      method: "HEAD",
      headers: { authorization: mock.authorization("alpha-objects") },
    },
  );
  assert.equal(head.headers.get("content-length"), "1000");

  for (const url of [
    "https://example.test/client/v4/zones",
    "http://api.cloudflare.com/client/v4/zones",
    "https://api.cloudflare.com:8443/client/v4/zones",
    "https://api.cloudflare.com.example.test/client/v4/zones",
    "https://api.cloudflare.com/client/v4/../v5/zones",
    `${base}/zones?page=1&page=2`,
  ]) {
    await assert.rejects(fetch(url, { headers }), MockViolation, url);
  }
});

void test("a script accepts only its own requests, in order and to the end", async () => {
  const response = { status: 200, headers: {}, body: "{}" };
  const make = (): ScriptedTransport =>
    new ScriptedTransport([{ request: { method: "GET", path: "/zones" }, response }]);
  const request = {
    operationId: "x",
    method: "GET",
    path: "/zones",
    query: {},
    body: undefined,
    authorization: undefined,
  };

  const good = make();
  assert.throws(() => {
    good.verify();
  }, /script_unfinished/u);
  assert.equal(await good.send(request), response);
  good.verify();
  await assert.rejects(good.send(request), MockViolation);
  assert.throws(() => {
    good.verify();
  }, /extra request/u);

  for (const change of [{ method: "PUT" }, { path: "/x" }, { query: { a: "1" } }, { body: {} }]) {
    const script = make();
    await assert.rejects(script.send({ ...request, ...change }), MockViolation);
    assert.throws(() => {
      script.verify();
    }, /script_mismatch/u);
  }
});

void test("S3 keeps accounts apart, although both have a bucket with the same name", async () => {
  const mock = new MockCloudflare();
  const query = { "list-type": "2", "max-keys": "2" };
  const list = (as: string, accountId: string, more = {}): ReturnType<typeof ask> =>
    askS3(mock, "/gallery-assets", { as, accountId, query: { ...query, ...more } });

  const own = await list("alpha-objects", alpha.id);
  assert.equal(own.status, 200);
  assert.match((await list("alpha-objects", beta.id)).body, /<Code>AccessDenied</u);
  assert.match((await list("beta-objects", alpha.id)).body, /<Code>AccessDenied</u);

  const token = /<NextContinuationToken>(.*?)</u.exec(own.body)?.[1] ?? "";
  const next = { "continuation-token": token };
  assert.equal((await list("alpha-objects", alpha.id, next)).status, 200);
  assert.equal((await list("beta-objects", beta.id, next)).status, 400);
  assert.equal((await list("alpha-objects", alpha.id, { ...next, prefix: "works/" })).status, 400);

  const head = await askS3(mock, "/gallery-assets/works/000.png", {
    as: "beta-objects",
    accountId: beta.id,
    method: "HEAD",
  });
  assert.equal(head.headers["x-amz-meta-artwork-id"], "beta-0");
  mock.verify();
});
