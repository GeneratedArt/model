import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getWorker,
  getWorkerConfiguration,
  inspectPagesDeployments,
  inspectWorkerDeployment,
  listPagesProjects,
  listWorkerBuilds,
  listWorkers,
  WORKER_OPERATIONS,
} from "@generatedart/cloudflare/inventory/workers";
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
  type TestHost,
  testHost,
  ZONE,
} from "../graph/support.ts";

const A = `/accounts/${ACCOUNT}`;
const SCRIPT = `${A}/workers/scripts/demo-api`;
const TAG = "7a90000000000000000000000000a001";
const COMMIT = "c".repeat(40);
const NAMES = [
  "demo-site",
  "demo-api",
  "demo-capture",
  "demo-bot",
  "demo-indexer",
  "demo-renderer",
];
const at = (minute: number) => `2026-01-01T00:0${minute}:00Z`;

const enabled = enable(WORKER_OPERATIONS);
const project = {
  id: CANARY,
  name: "art-pages",
  created_on: at(0),
  uses_functions: false,
  build_config: { web_analytics_token: CANARY },
  canonical_deployment: {
    created_on: at(1),
    env_vars: { KEY: { value: CANARY } },
    deployment_trigger: { metadata: { commit_hash: COMMIT, commit_message: CANARY } },
    latest_stage: { name: "deploy", status: "success" },
  },
};
const make = (operations = enabled): TestHost => {
  const h = testHost(operations, [...baseRows(), row("pages_project", "pages", "art-pages")]);
  const set = (path: string, answer: Parameters<typeof h.client.answers.set>[1]) =>
    h.client.answers.set(path, answer);
  set(
    `${A}/workers/scripts`,
    single([
      ...NAMES.map((id) => ({
        id,
        tag: id === "demo-api" ? TAG : CANARY,
        created_on: at(0),
        modified_on: at(1),
        compatibility_date: "2025-04-01",
        handlers: ["fetch"],
        has_assets: id === "demo-site",
        last_deployed_from: "wrangler",
        logpush: false,
        tail_consumers: [{ service: CANARY }],
      })),
      { id: "someone-elses-worker", tag: CANARY },
    ]),
  );
  set(SCRIPT, single(`export default {} // ${CANARY}`));
  set(
    `${SCRIPT}/settings`,
    single({
      compatibility_date: "2025-04-01",
      compatibility_flags: ["nodejs_compat"],
      annotations: { "workers/message": CANARY },
      bindings: [
        { type: "d1", name: "DB", database_id: D1 },
        { type: "kv_namespace", name: "SESSIONS", namespace_id: SESSIONS },
        { type: "kv_namespace", name: "OTHER", namespace_id: CANARY },
        { type: "r2_bucket", name: "ASSETS", bucket_name: "demo-assets" },
        { type: "queue", name: "RENDER_QUEUE", queue_name: "render-jobs" },
        { type: "queue", name: "LOST_QUEUE", queue_name: "" },
        { type: "ai", name: "AI" },
        { type: "future_thing", name: "NEW", value: CANARY },
        { type: "plain_text", name: "SITE_ORIGIN", text: CANARY },
        { type: "json", name: "LIMITS", json: { a: CANARY } },
        { type: "secret_text", name: "SECRET_NAME_CANARY", text: CANARY },
        { type: "secret_key", name: "KEY_NAME_CANARY", key_jwk: { k: CANARY } },
      ],
    }),
  );
  set(
    `${SCRIPT}/schedules`,
    single({ schedules: [{ cron: "*/5 * * * *", created_on: CANARY }, { cron: "0 0 * * *" }] }),
  );
  set(
    `/zones/${ZONE}/workers/routes`,
    single([
      { id: CANARY, pattern: "api.example.test/*", script: "demo-api" },
      { id: CANARY, pattern: "private.example.test/*", script: "someone-elses-worker" },
    ]),
  );
  set(
    `${A}/workers/domains`,
    single([
      {
        id: CANARY,
        service: "demo-api",
        hostname: "live.example.test",
        zone_id: ZONE,
        enabled: true,
      },
      { id: CANARY, service: "demo-api", hostname: "hidden.example.org", zone_id: CANARY },
      {
        id: CANARY,
        service: "someone-elses-worker",
        hostname: "private.example.test",
        zone_id: ZONE,
      },
    ]),
  );
  set(
    `${SCRIPT}/versions`,
    single({
      items: [
        { id: "version-b", number: 8, metadata: { source: "workersci", author_email: CANARY } },
        { id: "version-a", number: 7, metadata: { source: "wrangler" } },
      ],
    }),
  );
  const deployments = [
    {
      id: "d3",
      created_on: at(3),
      source: "wrangler",
      strategy: "percentage",
      author_email: CANARY,
      annotations: { "workers/message": CANARY },
      versions: [
        { version_id: "version-b", percentage: 10 },
        { version_id: "version-a", percentage: 90 },
      ],
    },
    {
      id: "d2",
      created_on: at(2),
      source: "api",
      strategy: "percentage",
      versions: [{ version_id: "version-old", percentage: 60 }],
    },
    {
      id: "d1",
      created_on: at(1),
      strategy: "mirrored",
      versions: [{ version_id: "version-old", percentage: 100 }],
    },
  ];
  set(
    `${SCRIPT}/deployments`,
    pages(deployments, 2).map((p) => ({ result: { deployments: "result" in p ? p.result : [] } })),
  );
  set(`${A}/pages/projects`, pages([{ name: "not-ours" }, project], 1));
  set(
    `${A}/pages/projects/art-pages/deployments`,
    single([
      { id: "p2", ...project.canonical_deployment, environment: "production" },
      {
        id: "p1",
        created_on: at(0),
        environment: "preview",
        deployment_trigger: { type: "ad_hoc" },
      },
      { id: "p0", environment: "preview" },
    ]),
  );
  set(
    `${A}/builds/workers/${TAG}/builds`,
    single([
      {
        build_uuid: "b2",
        created_on: at(4),
        status: "running",
        build_outcome: null,
        build_trigger_metadata: {
          commit_hash: "d".repeat(40),
          author: CANARY,
          build_trigger_source: "push",
          environment_variables: { A: CANARY },
        },
      },
      {
        build_uuid: "b1",
        created_on: at(0),
        stopped_on: at(1),
        status: "stopped",
        build_outcome: "success",
        build_trigger_metadata: { commit_hash: COMMIT },
      },
    ]),
  );
  return h;
};

describe("Workers, versions, builds and Pages", () => {
  const worker = { workerAlias: "api" };
  const foreign = { workerAlias: "someone-elses-worker" };
  adapterContract(make, [
    { tool: listWorkers, input: { accountAlias: "main" }, foreign: { accountAlias: "other" } },
    { tool: getWorker, input: worker, foreign },
    { tool: getWorkerConfiguration, input: worker, foreign },
    { tool: inspectWorkerDeployment, input: worker, foreign },
    { tool: listWorkerBuilds, input: worker, foreign },
    {
      tool: listPagesProjects,
      input: { accountAlias: "main" },
      foreign: { accountAlias: "other" },
    },
    {
      tool: inspectPagesDeployments,
      input: { projectAlias: "pages" },
      foreign: { projectAlias: "x" },
    },
  ]);

  it("maps the six components, and says whether each Builds ID is right", async () => {
    const h = make();
    const o = await check(listWorkers, h, { accountAlias: "main" });
    assert.equal(o.status, "ok");
    assert.deepEqual(
      o.data.map((w) => w.ref.alias),
      ["site", "api", "capture", "bot", "indexer", "renderer"],
    );
    assert.deepEqual(
      o.data.map((w) => w.buildsId),
      ["not_granted", "matches", ...Array<string>(4).fill("not_granted")],
    );
    const builds = h.directory.rows.filter((r) => r.ref.kind === "worker_build");
    for (const r of builds) r.more = { script_name: "demo-site" };
    const other = await run(listWorkerBuilds, h, worker);
    assert.equal(other.error?.code, "operation_disabled");
    for (const r of builds) r.more = { script_name: "demo-api" };
    const [first] = builds;
    assert.ok(first !== undefined);
    // Two grants for one Worker: neither is chosen.
    h.directory.rows.push({ ...first, ref: { ...first.ref, alias: "second" }, id: "b2" });
    assert.equal((await run(listWorkerBuilds, h, worker)).error?.code, "operation_disabled");
    h.directory.rows.pop();
    for (const r of builds) r.id = "another";
    const again = await run(getWorker, h, worker);
    assert.equal(again.data?.worker.buildsId, "differs");
  });

  it("maps bindings to references and shows no value or secret name", async () => {
    const o = await check(getWorkerConfiguration, make(), worker);
    assert.deepEqual(
      o.data?.bindings.map((b) => [b.name, b.type, b.target?.alias ?? null, b.targetState]),
      [
        ["DB", "d1", "catalogue", "granted"],
        ["SESSIONS", "kv_namespace", "sessions", "granted"],
        ["OTHER", "kv_namespace", null, "not_granted"],
        ["ASSETS", "r2_bucket", "assets", "granted"],
        ["RENDER_QUEUE", "queue", "render-jobs", "granted"],
        ["LOST_QUEUE", "queue", null, "missing"],
        ["AI", "ai", null, "none"],
        ["NEW", "unknown", null, "unknown"],
      ],
    );
    assert.deepEqual(o.data.variables, ["LIMITS", "SITE_ORIGIN"]);
    assert.equal(o.data.secrets, 2);
    assert.deepEqual(
      o.data.routes?.map((r) => r.pattern),
      ["api.example.test/*"],
    );
    assert.deepEqual(
      o.data.domains?.map((d) => d.hostname),
      ["live.example.test"],
    );
    assert.deepEqual(o.provenance.coverage.missing, ["domain: its zone is not granted"]);
    const text = JSON.stringify(o);
    for (const hidden of [
      "NAME_CANARY",
      "private.example",
      "hidden.example",
      QUEUES[0] ?? "",
      "someone",
    ]) {
      assert.ok(!text.includes(hidden), hidden);
    }
  });

  it("lists cron triggers, and tells none from not read", async () => {
    const h = make();
    const crons = async () => (await check(getWorkerConfiguration, h, worker)).data?.crons;
    assert.deepEqual(await crons(), ["*/5 * * * *", "0 0 * * *"]);
    h.client.answers.set(`${SCRIPT}/schedules`, single({ schedules: [] }));
    assert.deepEqual(await crons(), []);
    h.client.answers.set(`${SCRIPT}/schedules`, [{ result: { schedules: [] }, cut: true }]);
    assert.equal(await crons(), null);
    h.client.answers.set(`${SCRIPT}/schedules`, [{ error: "forbidden" }]);
    const o = await check(getWorkerConfiguration, h, worker);
    assert.equal(o.data?.crons, null);
    assert.ok(o.provenance.coverage.missing.includes("schedules: forbidden"));
  });

  it("tells a route that is missing from routes that could not be read", async () => {
    const h = make();
    h.client.answers.set(`/zones/${ZONE}/workers/routes`, single([]));
    assert.deepEqual((await run(getWorkerConfiguration, h, worker)).data?.routes, []);
    h.client.answers.set(`/zones/${ZONE}/workers/routes`, [{ error: "forbidden" }]);
    const o = await check(getWorkerConfiguration, h, worker);
    assert.equal(o.data?.routes, null);
    assert.ok(o.provenance.coverage.missing.includes("routes of zone/site-zone: forbidden"));
    h.directory.rows = h.directory.rows.filter((r) => r.ref.kind !== "zone");
    const none = await check(getWorkerConfiguration, h, worker);
    assert.equal(none.data?.routes, null);
    assert.ok(none.provenance.coverage.missing.includes("routes: no zone is granted"));
  });

  it("shows traffic by version and does not guess a commit", async () => {
    const h = make();
    const o = await check(inspectWorkerDeployment, h, worker);
    const [now, before] = o.data?.deployments ?? [];
    assert.equal(now?.active, true);
    assert.deepEqual(
      now.versions.map((v) => [v.number, v.percentage, v.source]),
      [
        [8, 10, "workersci"],
        [7, 90, "wrangler"],
      ],
    );
    assert.equal(now.traffic, "complete");
    assert.equal(now.commit, null);
    assert.equal(before?.active, false);
    assert.equal(before.traffic, "inconsistent");
    assert.equal(before.versions[0]?.number, null);
    assert.ok(o.nextCursor !== null);
    const rest = await check(inspectWorkerDeployment, make(), { ...worker, cursor: o.nextCursor });
    assert.deepEqual(
      rest.data?.deployments.map((d) => [d.active, d.strategy, d.traffic]),
      [[false, "unknown", "unknown"]],
    );
  });

  it("splits a provider page that is larger than the limit", async () => {
    const h = make();
    const first = await run(inspectWorkerDeployment, h, { ...worker, limit: 1 });
    const second = await run(inspectWorkerDeployment, h, {
      ...worker,
      limit: 1,
      cursor: first.nextCursor,
    });
    assert.deepEqual(
      [first, second].map((o) => o.data?.deployments.map((d) => d.active)),
      [[true], [false]],
    );
    assert.notEqual(
      first.data?.deployments[0]?.deployment,
      second.data?.deployments[0]?.deployment,
    );
    const other = await run(inspectWorkerDeployment, h, {
      ...worker,
      limit: 2,
      cursor: first.nextCursor,
    });
    assert.equal(other.error?.code, "cursor_invalid");
  });

  it("does not read source unless the operation was enabled, and returns only a digest", async () => {
    const closed = make([...WORKER_OPERATIONS]);
    const o = await check(getWorker, closed, { ...worker, includeSource: true });
    assert.equal(o.status, "partial");
    assert.equal(o.data.source, null);
    assert.deepEqual(o.provenance.coverage.missing, ["source: operation_disabled"]);
    assert.equal(closed.client.sent.length, 1);
    const open = await check(getWorker, make(), { ...worker, includeSource: true });
    assert.match(open.data?.source?.sha256 ?? "", /^sha256:[0-9a-f]{64}$/);
    const big = make();
    big.client.answers.set(SCRIPT, single("x".repeat(1_048_577)));
    const refused = await check(getWorker, big, { ...worker, includeSource: true });
    assert.deepEqual(refused.provenance.coverage.missing, ["source: response_too_large"]);
  });

  it("keeps builds apart from deployments, and needs the Builds ID", async () => {
    const o = await check(listWorkerBuilds, make(), worker);
    assert.deepEqual(
      o.data?.builds.map((b) => [b.status, b.outcome, b.commit]),
      [
        ["running", null, "d".repeat(40)],
        ["stopped", "success", COMMIT],
      ],
    );
    assert.ok(!JSON.stringify(o).includes("version"));
    const h = make();
    const none = await run(listWorkerBuilds, h, { workerAlias: "capture" });
    assert.equal(none.status, "unavailable");
    assert.match(none.error.reason, /no Builds ID/);
    assert.equal(h.client.sent.length, 0);
  });

  it("marks Pages deployments without a commit or a result as incomplete", async () => {
    const o = await check(inspectPagesDeployments, make(), { projectAlias: "pages" });
    assert.deepEqual(
      o.data?.deployments.map((d) => d.evidence),
      ["complete", "incomplete"],
    );
    assert.deepEqual(o.provenance.coverage.missing, ["deployment: malformed_response"]);
    const list = await check(listPagesProjects, make(), { accountAlias: "main" });
    assert.equal(list.data?.[0]?.production?.commit, COMMIT);
  });

  it("shows a Worker once when the list names it twice", async () => {
    const h = make();
    h.client.answers.set(
      `${A}/workers/scripts`,
      single([{ id: "demo-api", tag: TAG }, { id: "demo-api" }]),
    );
    const o = await run(listWorkers, h, { accountAlias: "main", filter: "api" });
    assert.equal(o.data?.length, 1);
  });
});

it("distinguishes default Builds refusal from synthetic paging, stale grant, and foreign metadata", async () => {
  const input = { workerAlias: "api", limit: 1 };
  const ordinary = make(WORKER_OPERATIONS);
  const refused = await run(listWorkerBuilds, ordinary, input);
  assert.equal(refused.error?.code, "operation_disabled");
  assert.equal(ordinary.client.sent.length, 0);
  const scoped = make();
  const path = `${A}/builds/workers/${TAG}/builds`;
  const first = { build_uuid: "b1", status: "running", created_on: at(0), external_script_id: TAG };
  scoped.client.answers.set(
    path,
    pages(
      [
        first,
        first,
        { ...first, build_uuid: "b2", external_script_id: "different-fixture-tag" },
        { ...first, build_uuid: "b3", account_id: "foreign-fixture" },
        { ...first, build_uuid: "b4", status: "stopped" },
      ],
      1,
    ),
  );
  const start = await run(listWorkerBuilds, scoped, input);
  assert.equal(start.status, "ok");
  assert.ok(start.nextCursor);
  const duplicate = await run(listWorkerBuilds, scoped, { ...input, cursor: start.nextCursor });
  assert.equal(duplicate.status, "partial");
  assert.deepEqual(duplicate.data.builds, []);
  assert.ok(duplicate.nextCursor);
  const foreign = await run(listWorkerBuilds, scoped, { ...input, cursor: duplicate.nextCursor });
  assert.equal(foreign.status, "partial");
  assert.deepEqual(foreign.data.builds, []);
  assert.ok(foreign.nextCursor);
  const otherAccount = await run(listWorkerBuilds, scoped, {
    ...input,
    cursor: foreign.nextCursor,
  });
  assert.equal(otherAccount.status, "partial");
  assert.deepEqual(otherAccount.data.builds, []);
  assert.ok(otherAccount.nextCursor);
  const last = await run(listWorkerBuilds, scoped, { ...input, cursor: otherAccount.nextCursor });
  assert.equal(last.status, "ok");
  assert.equal(last.data.builds[0]?.status, "stopped");
  const requests = scoped.client.sent.length;
  const wrongPageSize = await run(listWorkerBuilds, scoped, {
    workerAlias: "api",
    limit: 2,
    cursor: start.nextCursor,
  });
  assert.equal(wrongPageSize.error?.code, "cursor_invalid");
  assert.equal(scoped.client.sent.length, requests);
});
