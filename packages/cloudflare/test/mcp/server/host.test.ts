import assert from "node:assert/strict";
import { test } from "node:test";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { CATALOGUE, manifestView, schemaProblems } from "../../../src/mcp/registry/index.ts";
import { HOST_MANIFEST, INVENTORY, withInventory } from "../../../src/mcp/server/index.ts";
import { answer, grant, id, keys } from "../../identity/grants/world.ts";
import { OPERATIONS, queue, setUp } from "./hosted.ts";

test("a real read passes every lane and shows only what was granted", async () => {
  const { invoke, http, logged, identity, world } = await setUp();
  const got = await invoke("list_workers", { accountAlias: "shared" });
  assert.equal(got.status, "ok", JSON.stringify(got.error));
  const { items } = got.data as { items: { ref: { alias: string } }[] };
  assert.deepEqual(items.map((i) => i.ref.alias).sort(), ["api-dev", "jobs-dev"]);
  assert.equal(http.requests.length, 1);
  assert.equal(got.provenance.evidenceClass, "synthetic");
  assert.equal(got.provenance.manifestDigest, HOST_MANIFEST.digest);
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
