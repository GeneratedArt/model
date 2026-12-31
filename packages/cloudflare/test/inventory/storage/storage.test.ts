import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  inspectD1Database,
  inspectD1Schema,
  inspectDurableObject,
  inspectQueue,
  inspectR2Bucket,
  listD1Databases,
  listKvNamespaces,
  listR2Buckets,
  STORAGE_OPERATIONS,
} from "@generatedart/cloudflare/inventory/storage";
import { adapterContract, CANARY, check, run } from "../graph/contract.ts";
import {
  ACCOUNT,
  baseRows,
  enable,
  D1,
  pages,
  QUEUES,
  row,
  SESSIONS,
  single,
  type Page,
  STATE,
  type TestHost,
  testHost,
} from "../graph/support.ts";

const A = `/accounts/${ACCOUNT}`;
const [RENDER = "", DEAD = "", PIN = ""] = QUEUES;
const enabled = enable(STORAGE_OPERATIONS);
const rowsOf = (results: unknown[]) => [{ result: [{ success: true, results, meta: {} }] }];
const schemaRow = (object: string, column_name: string | null, more: object = {}) => ({
  ...{ object, kind: "table", parent: object, column_name, column_type: "TEXT" },
  primary_key: column_name === "id" ? 1 : 0,
  ...more,
});

const make = (operations = enabled): TestHost => {
  const rows = baseRows().map((r) =>
    r.ref.alias === "assets"
      ? { ...r, more: { object_prefix: "captures", object_prefix_two: "previews/small/" } }
      : r,
  );
  const h = testHost(operations, [
    ...rows,
    row("durable_object_namespace", "locks", "dddd0000000000000000000000000001"),
  ]);
  const { answers } = h.client;
  answers.set(
    `${A}/d1/database`,
    pages(
      [
        { uuid: CANARY, name: CANARY },
        { uuid: D1, name: CANARY, created_at: "2026-01-01T00:00:00Z", version: "production" },
      ],
      1,
    ),
  );
  answers.set(
    `${A}/d1/database/${D1}`,
    single({
      uuid: D1,
      name: CANARY,
      num_tables: 2,
      file_size: 4096,
      version: "production",
      read_replication: { mode: "auto" },
    }),
  );
  answers.set(
    `${A}/d1/database/${D1}/query`,
    rowsOf([
      schemaRow("artworks", "id"),
      schemaRow("artworks", "price", { column_type: CANARY }),
      schemaRow("captures", "id"),
      schemaRow("captures", 'x"); DROP TABLE artworks; --'),
      schemaRow("captures_hash", null, { kind: "index", parent: "captures", column_type: null }),
      schemaRow('y"); DROP TABLE artworks; --', "id"),
    ]),
  );
  answers.set(`${A}/r2/buckets`, [
    { result: { buckets: [{ name: CANARY }] } },
    {
      result: {
        buckets: [{ name: "demo-assets", creation_date: "2026-01-01T00:00:00Z", location: "weur" }],
      },
    },
  ]);
  answers.set(
    `${A}/r2/buckets/demo-assets`,
    single({ name: "demo-assets", creation_date: "2026-01-01T00:00:00Z", location: "weur" }),
  );
  answers.set("/demo-assets", [
    {
      result: [
        { key: `captures/${CANARY}.png`, size: 10, lastModified: "2026-01-01T00:00:00.000Z" },
        { key: "captures/b.png", size: 5, lastModified: "2026-01-02T00:00:00.000Z" },
      ],
    },
    {
      result: [{ key: "elsewhere/c.png", size: 1, lastModified: "2026-01-02T00:00:00.000Z" }],
    },
  ]);
  answers.set(
    `${A}/storage/kv/namespaces`,
    single([
      { id: SESSIONS, title: CANARY },
      { id: CANARY, title: CANARY },
      { id: STATE, title: CANARY },
    ]),
  );
  const queue = (id: string, producers: object[], consumers: object[]) => {
    answers.set(
      `${A}/queues/${id}`,
      single({
        queue_id: id,
        queue_name: CANARY,
        producers,
        producers_total_count: producers.length,
        consumers_total_count: consumers.length,
        settings: { delivery_paused: false, message_retention_period: 345600 },
      }),
    );
    answers.set(`${A}/queues/${id}/consumers`, single(consumers));
  };
  queue(
    RENDER,
    [{ type: "worker", script: "demo-api" }],
    [
      {
        type: "worker",
        script_name: "demo-capture",
        dead_letter_queue: "render-jobs-dlq",
        settings: { batch_size: 4, max_retries: 3, max_wait_time_ms: 10_000 },
      },
    ],
  );
  queue(DEAD, [], []);
  queue(
    PIN,
    [
      { type: "worker", script: "demo-api" },
      { type: "worker", script: CANARY },
    ],
    [],
  );
  answers.set(
    `${A}/workers/durable_objects/namespaces`,
    single([
      { id: CANARY, class: "Other", script: CANARY },
      {
        id: "dddd0000000000000000000000000001",
        class: "Locks",
        name: CANARY,
        script: "demo-api",
        use_sqlite: true,
      },
    ]),
  );
  return h;
};

describe("storage and queues", () => {
  const account = { input: { accountAlias: "main" }, foreign: { accountAlias: "other" } };
  adapterContract(make, [
    { tool: listD1Databases, ...account },
    { tool: listR2Buckets, ...account },
    { tool: listKvNamespaces, ...account },
    {
      tool: inspectD1Database,
      input: { databaseAlias: "catalogue" },
      foreign: { databaseAlias: "x" },
    },
    {
      tool: inspectD1Schema,
      input: { databaseAlias: "catalogue" },
      foreign: { databaseAlias: "x" },
    },
    { tool: inspectR2Bucket, input: { bucketAlias: "assets" }, foreign: { bucketAlias: "x" } },
    { tool: inspectQueue, input: { queueAlias: "render-jobs" }, foreign: { queueAlias: "x" } },
    {
      tool: inspectDurableObject,
      input: { namespaceAlias: "locks" },
      foreign: { namespaceAlias: "x" },
    },
  ]);

  it("connects the render queue to its Workers and its dead letter queue", async () => {
    const o = await check(inspectQueue, make(), { queueAlias: "render-jobs" });
    assert.equal(o.status, "ok");
    assert.deepEqual(
      o.data.producers?.map((p) => p.ref?.alias),
      ["api"],
    );
    assert.deepEqual(
      o.data.consumers?.map((c) => [
        c.worker?.alias,
        c.deadLetterQueue?.alias,
        c.deadLetter,
        c.batchSize,
        c.maxWaitMs,
        c.maxRetries,
      ]),
      [["capture", "render-dlq", "granted", 4, 10_000, 3]],
    );
    assert.equal(o.data.consumerState, "present");
  });

  it("tells no consumer from consumers it could not read", async () => {
    const pin = await check(inspectQueue, make(), { queueAlias: "pin-jobs" });
    assert.deepEqual([pin.data?.consumers, pin.data?.consumerState], [[], "none"]);
    // The second sender is not granted, so it is there without a name.
    assert.deepEqual(
      pin.data?.producers?.map((p) => p.ref?.alias ?? null),
      ["api", null],
    );
    const h = make();
    h.client.answers.set(`${A}/queues/${PIN}/consumers`, [{ error: "forbidden" }]);
    const denied = await check(inspectQueue, h, { queueAlias: "pin-jobs" });
    assert.equal(denied.status, "partial");
    assert.deepEqual([denied.data.consumers, denied.data.consumerState], [null, "unknown"]);
    h.client.answers.set(`${A}/queues/${RENDER}/consumers`, single([]));
    const torn = await check(inspectQueue, h, { queueAlias: "render-jobs" });
    assert.equal(torn.data?.consumerState, "unknown");
    assert.deepEqual(torn.provenance.coverage.missing, ["consumers: conflict"]);
  });

  it("does not read a cut-off empty list, or a consumer without a name, as no consumer", async () => {
    for (const page of [
      { result: [], cut: true },
      { result: [{ type: "worker", settings: {} }] },
    ]) {
      const h = make();
      h.client.answers.set(`${A}/queues/${DEAD}`, single({ queue_id: DEAD, producers: [] }));
      h.client.answers.set(`${A}/queues/${DEAD}/consumers`, [page]);
      const o = await check(inspectQueue, h, { queueAlias: "render-dlq" });
      assert.equal(o.status, "partial");
      assert.deepEqual([o.data.consumers, o.data.consumerState], [null, "unknown"]);
    }
  });

  it("tells a namespace that is gone from one it could not read", async () => {
    const h = make();
    const answer = async (page: Page) => {
      h.client.answers.set(`${A}/workers/durable_objects/namespaces`, [page]);
      return (await check(inspectDurableObject, h, { namespaceAlias: "locks" })).error?.code;
    };
    const path = `${A}/workers/durable_objects/namespaces`;
    const [page] = h.client.answers.get(path) as { result: Record<string, unknown>[] }[];
    const mine = page?.result.find((n) => n["class"] === "Locks");
    assert.ok(mine !== undefined);
    assert.equal(await answer({ result: [] }), "not_found");
    assert.equal(await answer({ result: [], cut: true }), "provider_unavailable");
    assert.equal(await answer({ result: [{ ...mine, use_sqlite: "yes" }] }), "malformed_response");
    assert.equal(await answer({ result: [{ class: "Lock" }] }), "malformed_response");
  });

  it("keeps the rest of a queue whose producers the provider left out", async () => {
    const h = make();
    h.client.answers.set(`${A}/queues/${DEAD}`, single({ queue_id: DEAD }));
    h.client.answers.set(`${A}/queues/${DEAD}/consumers`, single([]));
    const o = await check(inspectQueue, h, { queueAlias: "render-dlq" });
    assert.deepEqual([o.status, o.data?.producers], ["partial", null]);
    assert.equal(o.data?.consumerState, "none");
    assert.deepEqual(o.provenance.coverage.missing, ["producers: malformed_response"]);
  });

  it("reads a schema with one fixed query and leaves out unusual names", async () => {
    const h = make();
    const o = await check(inspectD1Schema, h, { databaseAlias: "catalogue" });
    const id = { name: "id", type: "TEXT", primaryKey: true };
    assert.deepEqual(o.data?.tables, [
      {
        name: "artworks",
        columns: [id, { name: "price", type: null, primaryKey: false }],
        indexes: [],
      },
      { name: "captures", columns: [id], indexes: ["captures_hash"] },
    ]);
    const bad = "table, column or index: malformed_response";
    assert.deepEqual(o.provenance.coverage.missing, [bad, bad]);
    assert.ok(!JSON.stringify(o).includes("DROP"));
    assert.deepEqual(
      h.client.sent.map((s) => s.call.params),
      [undefined],
    );
    const long = Array.from({ length: 2000 }, (_, i) => schemaRow(`t${i % 100}`, `c${i}`));
    h.client.answers.set(`${A}/d1/database/${D1}/query`, rowsOf(long));
    const cut = await check(inspectD1Schema, h, { databaseAlias: "catalogue" });
    assert.deepEqual(cut.provenance.coverage.missing, ["rest of the schema: row limit"]);
  });

  it("counts objects only below a granted folder, without names", async () => {
    const h = make();
    const asked = { bucketAlias: "assets", prefix: "captures/" };
    const o = await check(inspectR2Bucket, h, asked);
    assert.deepEqual(o.data?.objects, { count: 2, bytes: 15, newest: "2026-01-02T00:00:00.000Z" });
    const rest = await check(inspectR2Bucket, make(), { ...asked, cursor: o.nextCursor });
    assert.deepEqual(rest.data?.objects, { count: 0, bytes: 0, newest: null });
    assert.deepEqual(rest.provenance.coverage.missing, ["object: malformed_response"]);
    for (const [prefix, code] of [
      ["secret/", "policy_denied"],
      ["previews/", "policy_denied"],
      ["captures-private/", "policy_denied"],
      ["captures", "invalid_request"],
      ["captures/../secret/", "invalid_request"],
      ["/captures/", "invalid_request"],
      ["captures/%2e%2e/", "invalid_request"],
      ["", "invalid_request"],
    ] as const) {
      const other = make();
      const refused = await run(inspectR2Bucket, other, { bucketAlias: "assets", prefix });
      assert.equal(refused.error?.code, code, prefix);
      assert.equal(other.client.sent.length, 0);
    }
  });

  it("refuses an answer about another bucket", async () => {
    const h = make();
    h.client.answers.set(`${A}/r2/buckets/demo-assets`, single({ name: "other" }));
    const o = await run(inspectR2Bucket, h, { bucketAlias: "assets" });
    assert.equal(o.error?.code, "malformed_response");
  });

  it("keeps the bucket when S3 fails or is disabled, and sends no S3 request then", async () => {
    const asked = { bucketAlias: "assets", prefix: "captures/" };
    const h = make();
    h.client.answers.set("/demo-assets", [{ error: "forbidden" }]);
    const o = await check(inspectR2Bucket, h, asked);
    assert.deepEqual([o.status, o.data?.objects], ["partial", null]);
    assert.deepEqual(o.provenance.coverage.missing, ["objects: forbidden"]);
    const real = make(
      STORAGE_OPERATIONS.map((x) =>
        x.id === "r2.objects.list" ? { ...x, disabledReason: "off" } : x,
      ),
    );
    const closed = await check(inspectR2Bucket, real, asked);
    assert.deepEqual(closed.provenance.coverage.missing, ["objects: operation_disabled"]);
    assert.ok(real.client.sent.every((s) => s.call.operationId === "r2.buckets.get"));
  });

  it("names the Worker of a Durable Object namespace and says when a namespace is gone", async () => {
    const h = make();
    const o = await check(inspectDurableObject, h, { namespaceAlias: "locks" });
    assert.deepEqual(
      [o.data?.className, o.data?.sqlite, o.data?.worker?.alias],
      ["Locks", true, "api"],
    );
    const path = `${A}/workers/durable_objects/namespaces`;
    h.client.answers.set(path, [{ result: [], cut: true }]);
    const early = await run(inspectDurableObject, h, { namespaceAlias: "locks" });
    assert.equal(early.error?.code, "provider_unavailable");
    h.client.answers.set(path, single([]));
    assert.equal(
      (await run(inspectDurableObject, h, { namespaceAlias: "locks" })).error?.code,
      "not_found",
    );
  });

  it("has no operation that reads rows, values, keys or messages", () => {
    assert.deepEqual(
      STORAGE_OPERATIONS.filter((o) => o.dataClass === "content").map((o) => o.id),
      // Object names. The adapter only counts them.
      ["r2.objects.list"],
    );
    assert.ok(STORAGE_OPERATIONS.every((o) => o.risk === "READ"));
    assert.ok(
      STORAGE_OPERATIONS.every((o) => !/messages|values|objects$|export|purge/.test(o.path ?? "")),
    );
  });
});

it("does not release metadata for a matching database ID with a foreign account", async () => {
  const h = make();
  const other = { uuid: D1, account_id: CANARY, num_tables: 2 };
  h.client.answers.set(`${A}/d1/database/${D1}`, single(other));
  const detail = await run(inspectD1Database, h, { databaseAlias: "catalogue" });
  assert.equal(detail.error?.code, "malformed_response");
  assert.equal(detail.data, null);
  h.client.answers.set(`${A}/d1/database`, single([other]));
  const listed = await run(listD1Databases, h, { accountAlias: "main" });
  assert.equal(listed.status, "partial");
  assert.deepEqual(listed.data, []);
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(CANARY));
});

it("refuses an inventory result whose receipt names another operation or a changed policy", async () => {
  const h = make();
  h.client.onProvenance = { operationId: "d1.databases.list" };
  const detail = await run(inspectD1Database, h, { databaseAlias: "catalogue" });
  assert.equal(detail.error?.code, "malformed_response");
  const different = make();
  different.client.before = () => {
    different.authorizer.policyRevision = "policy-2";
  };
  const stopped = await run(inspectD1Database, different, { databaseAlias: "catalogue" });
  assert.equal(stopped.error?.code, "policy_denied");
  assert.equal(stopped.data, null);
});
