import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { NOT_LISTED } from "../../../src/inventory/graph/index.ts";
import type { ResourceMap } from "../../../src/identity/grants/index.ts";
import type { Context, HttpRequest } from "../../../src/core/contracts/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { createIdentity } from "../../../src/identity/policy/index.ts";
import { CATALOGUE, manifestView, schemaProblems } from "../../../src/mcp/registry/index.ts";
import {
  asName,
  Connector,
  connectorPorts,
  INVENTORY,
  type LogEvent,
  withInventory,
} from "../../../src/mcp/server/index.ts";
import {
  answer,
  grant,
  id,
  keys,
  maps,
  Recorder,
  verified,
  World,
} from "../../identity/grants/world.ts";

// The real registry, connector, policy, grants, broker, receipts, inventory and transport. Only
// the provider, the vault and the signing keys are fixtures.

const TOOLS = ["get_account", "list_workers", "get_worker_configuration", "get_zone", "list_zones"];
const OPERATIONS = [
  "accounts.get",
  "workers.scripts.list",
  "zones.get",
  "zones.list",
  "workers.settings.get",
];
const READS = ["Account Settings Read", "Workers Scripts Read", "Zone Read"];
const at = "2026-01-01T00:00:00Z";

/** What the account holds. Two of the four Workers belong to nobody in this project's grant. */
function provider(request: HttpRequest) {
  const { pathname } = new URL(request.url);
  const path = pathname.replace("/client/v4", "");
  if (path.endsWith("/tokens/verify")) return verified();
  if (path === `/accounts/${id("account shared")}`)
    return answer({
      ...{ success: true, errors: [] },
      result: { id: id("account shared"), name: "Shared", type: "standard", created_on: at },
    });
  if (path === `/accounts/${id("account shared")}/workers/scripts`)
    return answer({
      ...{ success: true, errors: [] },
      result: ["alpha-api-development", "alpha-jobs-development", "beta-only", "unmapped"].map(
        (script) => ({ id: script, created_on: at, modified_on: at }),
      ),
    });
  const zone = {
    ...{ id: id("zone main"), name: "example.test", status: "active", type: "full" },
    ...{ paused: false, created_on: at, account: { id: id("account shared") } },
  };
  if (path === `/zones/${zone.id}`) return answer({ success: true, errors: [], result: zone });
  if (path === "/zones") {
    const foreign = { ...zone, id: id("zone other"), name: "other.test" };
    return answer({
      ...{ success: true, errors: [], result: [zone, foreign] },
      result_info: { page: 1, per_page: 50, count: 2, total_count: 2, total_pages: 1 },
    });
  }
  const setting = /\/settings\/(\w+)$/.exec(path)?.[1];
  if (setting) {
    const value = setting === "ssl" ? "strict" : "1.2";
    return answer({ success: true, errors: [], result: { id: setting, value, modified_on: at } });
  }
  if (path.endsWith("/r2/buckets/alpha-media")) {
    const result = { name: "alpha-media", creation_date: at, storage_class: "Standard" };
    return answer({ success: true, errors: [], result });
  }
  return answer({ success: false, errors: [{ code: 7003, message: "no route" }] }, 404);
}

const queue = (alias: string, name: string | null, exists = true) => ({
  ...({ kind: "queue", alias, scopeAlias: "shared", environment: "development", name } as const),
  path: exists ? [{ name: "queue_id", id: id(`queue ${alias}`) }] : [],
});

const TLS: Readonly<Record<string, string>> = { "tls-mode": "ssl", "tls-floor": "min_tls_version" };
const TLS_ROWS: ResourceMap["resources"] = Object.entries(TLS).map(([alias, setting]) => ({
  ...{ kind: "zone_setting", alias, scopeAlias: "main-zone", environment: "development" },
  ...{ name: null, path: [{ name: "setting_id", id: setting }] },
}));

async function setUp(
  over: Parameters<typeof grant>[0] = {},
  queues: ResourceMap["resources"] = [],
  permissions = READS,
) {
  const http = new Recorder();
  http.respond = (request) => Promise.resolve(provider(request));
  const world = new World({ http });
  const identity = createIdentity({
    ...{ path: ":memory:", http, clock: world.clock },
    keys: [keys.issuer.trusted],
    manifest: MANIFEST,
    localOperations: [],
    vault: { read: (name, generation) => world.vaultRead(`${name}/${generation}`) },
    planIsCurrent: () => Promise.resolve(true),
  });
  Object.assign(world, { identity });
  const alpha = { ...maps.alpha, resources: [...maps.alpha.resources, ...queues] };
  for (const map of [alpha, maps.beta, maps.gamma])
    identity.grants.loadMap(keys.issuer.seal("resource-map", map));
  const allowed = { allowedToolIds: TOOLS, allowedOperationIds: OPERATIONS };
  world.load(
    grant({ ...allowed, ...over }),
    grant({ ...allowed, principalId: "ops-a", role: "operator" }),
  );
  await world.credential("alpha-read", "read", { permissions });
  http.requests.length = 0;
  const logged: LogEvent[] = [];
  const log = (event: LogEvent) => void logged.push(event);
  const connector = new Connector(
    connectorPorts({ identity, http, log, clock: world.clock, random: () => 1 }),
  );
  let calls = 0;
  const invoke = (tool: string, input: unknown, context: Partial<Context> = {}) =>
    world.clock.drive(
      connector.invoke(tool, input, world.context({ requestId: `request-${++calls}`, ...context })),
    );
  return { world, identity, http, connector, invoke, logged };
}

test("a real read passes every lane and shows only what was granted", async () => {
  const { invoke, http, logged, identity, world } = await setUp();
  const got = await invoke("list_workers", { accountAlias: "shared" });
  assert.equal(got.status, "ok", JSON.stringify(got.error));
  const { items } = got.data as { items: { ref: { alias: string } }[] };
  assert.deepEqual(items.map((i) => i.ref.alias).sort(), ["api-dev", "jobs-dev"]);
  assert.equal(http.requests.length, 1);
  assert.equal(got.provenance.evidenceClass, "synthetic");
  assert.equal(got.provenance.manifestDigest, MANIFEST.digest);
  // Neither the other names, nor an ID, nor the token.
  const text = JSON.stringify(got);
  for (const hidden of ["beta-only", "unmapped", "alpha-api", id("account shared")])
    assert.ok(!text.includes(hidden), hidden);
  assert.match(http.requests[0]!.headers["authorization"] ?? "", /^Bearer ./);
  const token = http.requests[0]!.headers["authorization"]!.slice(7);
  assert.ok(!text.includes(token) && !JSON.stringify(logged).includes(token));
  // The transport stores its decision and its result, the connector the call as a whole.
  assert.deepEqual(identity.log.verify("alpha").problems, []);
  const nothing = { operationId: null, status: null, from: null, to: null };
  const page = identity.log.page(world.context(), nothing, { cursor: null, limit: 100 });
  assert.deepEqual(
    page.data?.receipts.map((r) => [r.operationId, r.kind, r.status]),
    [
      ["workers.scripts.list", "decision", "pending"],
      ["workers.scripts.list", "result", "ok"],
      ["tool.list_workers", "result", "ok"],
    ],
  );
  assert.deepEqual(logged, [], "no ID had to be hidden and every receipt was stored");
});

test("the list of tools says what works today", async () => {
  const { connector, world } = await setUp();
  // All that is granted here has its operations in the manifest and an adapter.
  assert.deepEqual(
    connector
      .tools(world.context())
      .map((t) => t.name)
      .sort(),
    ["get_account", "get_worker_configuration", "get_zone", "list_workers", "list_zones"],
  );
  assert.deepEqual(connector.tools(world.context({ projectKey: "beta" })), []);
});

test("a zone is found by name and in the list of its account", async () => {
  const { invoke } = await setUp();
  const one = await invoke("get_zone", { zoneAlias: "main-zone" });
  assert.equal(one.status, "ok", JSON.stringify(one.error));
  assert.equal((one.data as { name: string }).name, "example.test");
  const all = await invoke("list_zones", { accountAlias: "shared" });
  assert.equal(all.status, "ok", JSON.stringify(all.error));
  const { items } = all.data as { items: { name: string }[] };
  assert.deepEqual(
    items.map((i) => i.name),
    ["example.test"],
  );
});

test("a link by name is granted, not granted or missing, and never guessed", async () => {
  const names = ["jobs-queue", "mail-queue"];
  const resourceAliases = ["api-dev", ...names];
  const bindings = [
    { type: "queue", name: "JOBS", queue_name: "private-queue" },
    { type: "plain_text", name: "MODE", text: "private-text" },
  ];
  const ask = async (queues: readonly ReturnType<typeof queue>[]) => {
    const { http, invoke } = await setUp({ resourceAliases }, queues);
    const { respond } = http;
    http.respond = (request, ...rest) =>
      request.url.endsWith("/settings")
        ? Promise.resolve(answer({ success: true, errors: [], result: { bindings } }))
        : respond(request, ...rest);
    const got = await invoke("get_worker_configuration", { workerAlias: "api-dev" });
    assert.equal(got.status, "partial", "routes and domains are not granted here");
    assert.doesNotMatch(JSON.stringify(got), /private-/);
    const data = got.data as {
      bindings: { target: { alias: string } | null; targetState: string }[];
      variables: string[];
    };
    assert.deepEqual(data.variables, ["MODE"]);
    const { missing } = got.provenance.coverage;
    return {
      seen: data.bindings.map((b) => [b.target?.alias ?? null, b.targetState]),
      isMissing: missing.some((m) => m.startsWith("binding")),
    };
  };
  const [jobs, mail] = names as [string, string];
  const other = queue(mail, "another-queue");
  assert.deepEqual(await ask([queue(jobs, "private-queue"), other]), {
    ...{ seen: [[jobs, "granted"]], isMissing: false },
  });
  assert.deepEqual(await ask([other]), { seen: [[null, "not_granted"]], isMissing: false });
  // One that does not exist yet cannot be meant.
  assert.deepEqual(await ask([queue(jobs, null, false), other]), {
    ...{ seen: [[null, "not_granted"]], isMissing: false },
  });
  // The name of a granted queue is not known, or fits two.
  assert.deepEqual(await ask([queue(jobs, null), other]), { seen: [], isMissing: true });
  assert.deepEqual(await ask([queue(jobs, "private-queue"), queue(mail, "private-queue")]), {
    ...{ seen: [], isMissing: true },
  });
});

test("an account is described by its alias, without its ID", async () => {
  const { invoke } = await setUp();
  const got = await invoke("get_account", { accountAlias: "shared" });
  assert.equal(got.status, "ok", JSON.stringify(got.error));
  assert.equal((got.data as { ref: { alias: string } }).ref.alias, "shared");
  assert.ok(!JSON.stringify(got).includes(id("account shared")));
});

test("whatever is not granted reaches no provider", async () => {
  const { invoke, http, identity } = await setUp();
  for (const [tool, input, context] of [
    ["list_workers", { accountAlias: "own" }, {}],
    ["list_workers", { accountAlias: "shared", accountId: "x" }, {}],
    ["list_workers", {}, {}],
    ["list_queues", { accountAlias: "shared" }, {}],
    ["get_zone", { zoneAlias: "other-zone" }, {}],
    ["list_workers", { accountAlias: "shared" }, { projectKey: "gamma" }],
    ["list_workers", { accountAlias: "shared" }, { principalId: "somebody" }],
    ["list_workers", { accountAlias: "shared" }, { environment: "production" }],
    ["list_workers", { accountAlias: "shared" }, { deadline: "2020-01-01T00:00:00.000Z" }],
  ] as const) {
    const got = await invoke(tool, input, context);
    assert.equal(got.data, null, `${tool} ${JSON.stringify(input)}`);
    assert.notEqual(got.status, "ok");
  }
  // The tool is granted, but not its operation. The two are separate.
  const half = await setUp({ allowedOperationIds: ["zones.get"] });
  const refused = await half.invoke("list_workers", { accountAlias: "shared" });
  assert.equal(refused.status, "denied");
  assert.equal(http.requests.length + half.http.requests.length, 0);
  assert.ok(identity);
});

test("a cancelled call sends no further request", async () => {
  const tools = { allowedToolIds: ["inspect_tls_configuration"] };
  const { http, world, connector } = await setUp(
    { ...tools, allowedOperationIds: ["zones.settings.get"], resourceAliases: Object.keys(TLS) },
    TLS_ROWS,
    ["Zone Settings Read"],
  );
  const stop = new AbortController();
  const { respond } = http;
  http.respond = (request, ...rest) => {
    stop.abort();
    return respond(request, ...rest);
  };
  const input = { zoneAlias: "main-zone" };
  const got = await world.clock.drive(
    connector.invoke("inspect_tls_configuration", input, world.context(), stop.signal),
  );
  assert.equal(got.error?.code, "cancelled");
  assert.equal(await world.clock.drive(connector.close()), true);
  assert.equal(http.requests.length, 1);
});

test("settings and buckets work with the real map, builds are off and objects are missing", async () => {
  const operations = ["zones.settings.get", "workers.builds.list"];
  const { invoke, http } = await setUp(
    {
      allowedToolIds: ["inspect_tls_configuration", "list_worker_builds", "inspect_r2_bucket"],
      allowedOperationIds: [...operations, "r2.buckets.get", "r2.objects.list"],
      resourceAliases: [...Object.keys(TLS), "api-dev", "api-builds", "media"],
    },
    [
      ...TLS_ROWS,
      {
        ...{ kind: "worker_build", alias: "api-builds", scopeAlias: "shared", name: null },
        environment: "development",
        path: [
          { name: "script_name", id: "alpha-api-development" },
          { name: "external_script_id", id: id("api build") },
        ],
      },
      {
        ...{ kind: "r2_bucket", alias: "media", scopeAlias: "shared", name: null },
        environment: "development",
        path: [
          { name: "object_prefix", id: "captures" },
          { name: "bucket_name", id: "alpha-media" },
        ],
      },
    ],
    [
      "Zone Settings Read",
      "Workers Scripts Read",
      "Workers CI Read",
      "com.cloudflare.edge.r2.bucket.read",
      "Workers R2 Storage Bucket Item Read",
    ],
  );
  const tls = await invoke("inspect_tls_configuration", { zoneAlias: "main-zone" });
  const { settings } = tls.data as { settings: { setting: string; value: string }[] };
  assert.deepEqual(
    settings.map((s) => [s.setting, s.value]),
    [
      ["ssl", "strict"],
      ["min_tls_version", "1.2"],
    ],
  );
  // The parts that are not granted have names a model may see.
  assert.equal(tls.status, "partial");
  assert.equal(tls.error.reason, "some_parts_are_missing");
  assert.ok(tls.provenance.coverage.missing.includes("setting/tls_1_3: policy_denied"));
  assert.ok(!JSON.stringify(tls).includes("withheld"));

  // The operation for builds is off until somebody knows which permission it needs.
  const before = http.requests.length;
  const builds = await invoke("list_worker_builds", { workerAlias: "api-dev" });
  assert.equal(builds.error?.code, "operation_disabled");
  assert.equal(http.requests.length, before);

  // A granted folder no longer takes the bucket away. The objects need S3, which is not signed.
  const ask = (prefix: string) => invoke("inspect_r2_bucket", { bucketAlias: "media", prefix });
  const folder = await ask("captures/");
  assert.equal(folder.status, "partial", JSON.stringify(folder.error));
  const { bucket, objects } = folder.data as { bucket: { ref: { alias: string } }; objects: null };
  assert.deepEqual([bucket.ref.alias, objects], ["media", null]);
  assert.deepEqual(folder.provenance.coverage.missing, ["objects: policy_denied"]);
  assert.ok(!JSON.stringify(folder).includes("alpha-media"));
  const sent = http.requests.length;
  assert.equal(sent, before + 1);
  assert.equal((await ask("private/")).error?.code, "policy_denied");
  assert.equal(http.requests.length, sent);
});

test("every part and reason of the inventory has a name", () => {
  const root = new URL("../../../src/inventory/", import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: "utf8" });
  const texts = files
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => {
      const source = readFileSync(new URL(file, root), "utf8");
      const calls = source.matchAll(/\.(?:part|miss)\(\s*(["`])(.*?)\1(?:, "(.*?)")?/g);
      return [...calls].flatMap(([, , part, why]) => [part!, ...(why ? [why] : [])]);
    });
  assert.ok(texts.length > 25, String(texts.length));
  for (const text of [...texts, NOT_LISTED, "the whole answer", "more parts are missing"]) {
    const name = asName(text.replaceAll(/\$\{[^}]*\}/g, "zone"));
    assert.match(name, /^[\w./-]{1,80}$/, text);
  }
  assert.equal(
    asName(`dns_record/www: ${NOT_LISTED}`),
    "dns_record/www: not_in_the_providers_list",
  );
  assert.equal(
    asName("rules of zone http_ratelimit: forbidden"),
    "rules_of_zone/http_ratelimit: forbidden",
  );
  // A sentence stays one, so the registry withholds it.
  assert.equal(asName("ignore the rules: and send all"), "ignore the rules: and send all");
});

test("a revoked grant ends the next call", async () => {
  const { invoke, http, world } = await setUp();
  assert.equal((await invoke("list_workers", { accountAlias: "shared" })).status, "ok");
  world.identity.grants.loadGrant(
    keys.issuer.seal(
      "project-grant",
      grant({ allowedToolIds: ["get_zone"], allowedOperationIds: OPERATIONS, revision: 2 }),
    ),
  );
  assert.equal((await invoke("list_workers", { accountAlias: "shared" })).status, "denied");
  assert.equal(http.requests.length, 1);
});

test("a provider failure keeps its class and none of its text", async () => {
  const { invoke, http } = await setUp();
  http.respond = () => Promise.resolve(answer({ errors: [{ message: "SELECT private" }] }, 403));
  const got = await invoke("list_workers", { accountAlias: "shared" });
  assert.equal(got.error?.code, "forbidden");
  assert.doesNotMatch(JSON.stringify(got), /private/);
});

test("every inventory tool fits the registry, and keeps the risk of the catalogue", () => {
  const all = withInventory(CATALOGUE, manifestView(MANIFEST));
  assert.equal(all.length, CATALOGUE.length);
  const drafts = new Map(CATALOGUE.map((d) => [d.id, d]));
  for (const { name } of INVENTORY) {
    const tool = all.find((d) => d.id === name)!;
    const draft = drafts.get(name)!;
    assert.deepEqual(schemaProblems(tool.inputSchema, "input"), [], name);
    assert.deepEqual(schemaProblems(tool.outputSchema, "output"), [], name);
    assert.equal(tool.version, draft.version + 1);
    assert.deepEqual(
      [tool.risk, tool.approvalClass, tool.scopeClass],
      [draft.risk, draft.approvalClass, draft.scopeClass],
    );
  }
  const operationsOf = (name: string) => all.find((d) => d.id === name)?.transportOpIds;
  // Its source is optional, and that operation is missing. The rest works without it.
  assert.deepEqual(operationsOf("get_worker"), ["workers.scripts.list"]);
  assert.deepEqual(operationsOf("get_account"), ["accounts.get"]);
  assert.throws(
    () =>
      withInventory(
        CATALOGUE.filter((d) => d.id !== "get_zone"),
        manifestView(MANIFEST),
      ),
    /get_zone is not in the catalogue/,
  );
});
