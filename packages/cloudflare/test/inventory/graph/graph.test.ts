import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ConnectorError,
  type Context,
  createContext,
  type Outcome,
} from "@generatedart/cloudflare";
import {
  buildGraph,
  defineTool,
  type Edge,
  findPath,
  given,
  type Graph,
  GRAPH_PROPERTIES,
  type GraphPage,
  type GraphQuery,
  localRead,
  namesOf,
  type Node,
  type Parts,
  queryGraph,
  readSource,
  type SourceSnapshot,
} from "@generatedart/cloudflare/inventory/graph";
import { parseJsonc } from "../../../src/inventory/graph/config.ts";
import {
  baseRows,
  context,
  D1,
  row,
  SESSIONS,
  source,
  TestDirectory,
  type TestHost,
  testHost,
} from "./support.ts";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const graphOf = (from: SourceSnapshot = source(), rows = baseRows()): Graph =>
  buildGraph(readSource(from, namesOf(new TestDirectory(rows), context())), {
    environment: "development",
    now: NOW,
    maxAgeMs: 60_000,
  });
const node = (g: { nodes: Node[] }, key: string) => g.nodes.find((n) => n.key === key);
const edge = (g: { edges: Edge[] }, from: string, to: string) =>
  g.edges.find((e) => e.from === from && e.to === to);
const codes = (g: { issues: { code: string }[] }) =>
  [...new Set(g.issues.map((i) => i.code))].sort();

describe("the configured graph", () => {
  const g = graphOf();

  it("follows a render job from the API to stored captures", () => {
    assert.deepEqual(findPath(g, "main/worker/api", "main/r2_bucket/assets"), [
      "main/worker/api",
      "main/r2_bucket/assets",
    ]);
    assert.deepEqual(findPath(g, "main/queue/render-jobs", "main/r2_bucket/assets"), [
      "main/queue/render-jobs",
      "main/worker/capture",
      "main/r2_bucket/assets",
    ]);
    assert.equal(edge(g, "main/worker/api", "main/queue/render-jobs")?.type, "produces_to");
    assert.equal(
      edge(g, "main/queue/render-jobs", "main/worker/capture")?.attributes["maxRetries"],
      3,
    );
    assert.equal(
      edge(g, "main/queue/render-jobs", "main/queue/render-dlq")?.type,
      "dead_letters_to",
    );
  });

  it("reports the missing pin consumer as unknown, apart from the dead-letter queue", () => {
    const pin = node(g, "~/worker/unconfirmed-consumer.pin-jobs");
    assert.equal(pin?.state, "unknown");
    assert.equal(pin.reason, "consumer_unconfirmed");
    assert.equal(findPath(g, "main/worker/bot", "~/worker/unconfirmed-consumer.pin-jobs"), null);
    assert.equal(node(g, "~/worker/unconfirmed-consumer.render-dlq")?.reason, "dead_letter_unread");
  });

  it("shares one node between Workers and keeps every file as evidence", () => {
    const database = node(g, "main/d1_database/catalogue");
    assert.equal(database?.state, "configured");
    assert.equal(database.evidence.length, 3);
  });

  it("includes the site, the app without a deployment, and the job with an unnamed database", () => {
    assert.equal(edge(g, "main/worker/site", "~/static_assets/site")?.type, "serves");
    assert.equal(node(g, "~/application/app")?.reason, "no_deployment_configuration");
    const read = g.edges.find((e) => e.type === "reads");
    assert.equal(read?.from, "~/job/sync-d1-to-jekyll");
    assert.equal(read.state, "unknown");
  });

  it("never claims that anything runs, and contains no provider ID or variable value", () => {
    assert.ok(g.nodes.every((n) => n.state !== "observed" && n.observedAt === null));
    const text = JSON.stringify(g);
    for (const hidden of [D1, SESSIONS, "https://art.example.test", "https://api.example.test"]) {
      assert.ok(!text.includes(hidden));
    }
    assert.deepEqual(node(g, "main/worker/api")?.attributes["variables"], ["SITE_ORIGIN"]);
  });

  it("does not carry bindings into a named environment", () => {
    const p = graphOf(source({ wranglerEnvironment: "production" }));
    assert.deepEqual(
      p.edges.filter((e) => e.type === "uses" || e.type === "produces_to"),
      [],
    );
    assert.ok(codes(p).includes("binding_not_inherited"));
    assert.equal(node(p, "~/worker/demo-bot-production")?.reason, "environment_not_declared");
    assert.equal(
      p.edges.find((e) => e.type === "has_route" && e.from === "site-zone/zone/site-zone")?.state,
      "configured",
    );
  });

  it("links a variable to a Worker only when the route is in the same environment", () => {
    const e = g.edges.find((x) => x.type === "refers_to" && x.from === "main/worker/bot");
    assert.equal(e?.state, "unknown");
    assert.equal(e.reason, "other_environment");
    const top = graphOf(
      source({
        edit: (_, t) =>
          t.replace("[env.production]\nroutes", "[limits]\ncpu_ms = 5\n[unused]\nroutes"),
      }),
    );
    assert.equal(
      top.edges.find((x) => x.type === "refers_to" && x.from === "main/worker/capture"),
      undefined,
    );
  });

  it("marks a stand-in ID as unknown", () => {
    for (const id of ["00000000-0000-0000-0000-000000000000", "<YOUR_ID>", "REPLACE_ME", "TODO"]) {
      const p = graphOf(source({ edit: (_, t) => t.replace(SESSIONS, id) }));
      const e = p.edges.find((x) => x.from === "main/worker/api" && x.via === "SESSIONS");
      assert.equal(e?.state, "unknown");
      assert.ok(codes(p).includes("placeholder_binding"));
    }
  });

  it("survives a directory that cannot look up a name, and says so", () => {
    const directory = new TestDirectory(baseRows());
    const asked = new Set<string>();
    directory.aliasOfName = (_context, kind) => {
      asked.add(kind);
      throw new ConnectorError("operation_disabled", "no names");
    };
    const parts = readSource(source(), namesOf(directory, context()));
    assert.deepEqual([...asked], ["queue"]);
    assert.ok(parts.nodes.some((n) => n.key === "main/worker/api"));
    assert.ok(!parts.nodes.some((n) => n.key === "main/queue/render-jobs"));
    assert.deepEqual(
      parts.issues.filter((i) => i.subjects.length === 0),
      [{ code: "name_unresolved", subjects: [], evidence: [] }],
    );
    directory.aliasOfName = () => {
      throw new TypeError("a fault");
    };
    assert.throws(() => readSource(source(), namesOf(directory, context())), TypeError);
  });

  it("keeps a Worker that is called and has no file here", () => {
    const service = '[[services]]\nbinding = "MAIL"\nservice = "demo-mail"\n';
    const edit = (path: string, t: string) => (path.includes("bot") ? `${t}\n${service}` : t);
    const rows = [...baseRows(), row("worker", "mail", "demo-mail")];
    const called = graphOf(source({ edit }), rows);
    const mail = node(called, "main/worker/mail");
    assert.deepEqual([mail?.state, mail?.reason], ["unknown", "not_declared"]);
    const link = edge(called, "main/worker/bot", "main/worker/mail");
    assert.deepEqual([link?.via, link?.state], ["MAIL", "unknown"]);
    assert.ok(!codes(called).includes("dangling_reference"));
    const declared = graphOf(
      source({ edit: (path, t) => edit(path, t).replace('"demo-mail"', '"demo-api"') }),
    );
    assert.equal(node(declared, "main/worker/api")?.state, "configured");
    assert.equal(edge(declared, "main/worker/bot", "main/worker/api")?.state, "configured");
  });

  it("does not choose between two files that declare one Worker", () => {
    const twice = graphOf(
      source({ edit: (path, t) => (path.includes("bot") ? t.replace("demo-bot", "demo-api") : t) }),
    );
    assert.equal(node(twice, "main/worker/api")?.reason, "conflicting_reports");
    assert.equal(findPath(twice, "main/worker/api", "main/queue/render-jobs"), null);
  });

  it("does not choose between two references for one name", () => {
    const rows = [...baseRows(), row("r2_bucket", "assets-again", "demo-assets")];
    const p = graphOf(source(), rows);
    assert.equal(node(p, "main/r2_bucket/assets"), undefined);
    assert.equal(node(p, "~/r2_bucket/demo-assets")?.ref, null);
  });

  it("does not choose between two consumers of one queue", () => {
    const consumer = '\n[[queues.consumers]]\nqueue = "render-jobs"\n';
    const p = graphOf(source({ edit: (path, t) => (path.includes("indexer") ? t + consumer : t) }));
    assert.equal(findPath(p, "main/worker/api", "main/worker/capture"), null);
    assert.ok(codes(p).includes("several_consumers"));
  });

  it("does not choose between two accounts that both have the name", () => {
    const rows = [
      ...baseRows(),
      row("account", "second", "acc2"),
      row("worker", "api", "demo-api", { scope: "second" }),
    ];
    const p = graphOf(source(), rows);
    assert.equal(node(p, "~/worker/demo-api")?.ref, null);
    assert.equal(node(p, "main/worker/api"), undefined);
  });

  it("reports a file it cannot read, and a setting it does not know", () => {
    const p = graphOf(source({ edit: (path, t) => (path.includes("capture") ? "name = [" : t) }));
    assert.equal(node(p, "main/worker/capture"), undefined);
    assert.ok(codes(p).includes("unreadable_source"));
    const q = graphOf(
      source({ edit: (path, t) => (path.includes("bot") ? `new_thing = 1\n${t}` : t) }),
    );
    assert.ok(codes(q).includes("setting_not_modelled"));
  });

  it("refuses a branch name and a path outside the repository", () => {
    assert.throws(() => graphOf(source({ revision: "main" })), TypeError);
    assert.throws(
      () => graphOf(source({ files: [{ path: "../wrangler.toml", text: "" }] })),
      TypeError,
    );
  });

  it("gives the same digest for the same facts, and another after a change", () => {
    assert.equal(graphOf(source({ files: source().files.reverse() })).digest, g.digest);
    const changed = source({ edit: (_, t) => t.replace("max_retries = 3", "max_retries = 5") });
    assert.notEqual(graphOf(changed).digest, g.digest);
  });

  it("reads comments and trailing commas without touching strings", () => {
    const text = '{ /* a */ "url": "https://x//y", "list": [1, 2, /* b */ ], // c\n }';
    assert.deepEqual(parseJsonc(text), { url: "https://x//y", list: [1, 2] });
    assert.throws(() => parseJsonc('{ "__proto__": {} }'));
    assert.throws(() => parseJsonc("[1]"));
  });
});

describe("joining reports", () => {
  const seen = (alias: string, over: Partial<Node> = {}): Node => ({
    key: `main/worker/${alias}`,
    kind: "worker",
    ref: { kind: "worker", alias, scopeAlias: "main", environment: "development" },
    origin: "provider",
    state: "observed",
    reason: null,
    parent: null,
    attributes: {},
    evidence: [
      {
        origin: "provider",
        tool: "t",
        grantRevision: "g1",
        evidenceClass: "synthetic",
        requestId: null,
      },
    ],
    observedAt: new Date(NOW).toISOString(),
    ...over,
  });
  const link = (from: string, to: string): Edge => ({
    from: `main/worker/${from}`,
    to: `main/worker/${to}`,
    type: "calls_service",
    via: null,
    origin: "provider",
    state: "observed",
    reason: null,
    attributes: {},
    evidence: seen("a").evidence,
  });
  const build = (parts: Partial<Parts>) =>
    buildGraph(
      { nodes: [], edges: [], issues: [], ...parts },
      { environment: "development", now: NOW, maxAgeMs: 60_000 },
    );

  it("walks a loop once", () => {
    const g = build({
      nodes: ["a", "b", "c"].map((n) => seen(n)),
      edges: [link("a", "b"), link("b", "a"), link("b", "c"), link("c", "c")],
    });
    assert.deepEqual(findPath(g, "main/worker/a", "main/worker/c"), [
      "main/worker/a",
      "main/worker/b",
      "main/worker/c",
    ]);
    assert.equal(findPath(g, "main/worker/c", "main/worker/a"), null);
  });

  it("does not trust an observation that is old, undated or from the future", () => {
    for (const observedAt of [
      new Date(NOW - 60_001).toISOString(),
      null,
      new Date(NOW + 1).toISOString(),
    ]) {
      const g = build({ nodes: [seen("a", { observedAt }), seen("b")], edges: [link("a", "b")] });
      assert.equal(node(g, "main/worker/a")?.reason, "stale");
      assert.equal(g.edges[0]?.state, "unknown");
      assert.equal(findPath(g, "main/worker/a", "main/worker/b"), null);
    }
  });

  it("drops an edge to something nobody reported, and says so", () => {
    const g = build({ nodes: [seen("a")], edges: [link("a", "b")] });
    assert.deepEqual(g.edges, []);
    assert.deepEqual(codes(g), ["dangling_reference"]);
  });

  it("keeps identical reports as one and conflicting ones as unknown", () => {
    assert.equal(build({ nodes: [seen("a"), seen("a")] }).nodes[0]?.state, "observed");
    const g = build({ nodes: [seen("a"), seen("a", { attributes: { x: 1 } }), seen("a")] });
    assert.equal(g.nodes[0]?.reason, "conflicting_reports");
  });

  it("refuses a state without matching evidence", () => {
    for (const over of [
      { evidence: [] },
      { state: "configured" as const },
      { origin: "source" as const },
      {
        ref: { kind: "worker", alias: "a", scopeAlias: "main", environment: "production" } as const,
      },
      { ref: null },
      { key: "main/worker/b" },
      { key: "~/worker/a..b", ref: null },
    ]) {
      assert.throws(() => build({ nodes: [seen("a", over)] }), TypeError);
    }
  });
});

describe("asking the graph", () => {
  const g = graphOf();
  const operation = localRead("inventory.test.list");
  const toolFor = (graph: Graph, op = operation) =>
    defineTool<GraphQuery, GraphPage>({
      name: "test",
      description: "",
      operations: [],
      properties: GRAPH_PROPERTIES,
      output: given({}),
      run: (session, asked) => queryGraph(session, op, graph, asked),
    });
  const tool = toolFor(g);
  const ask = (h: TestHost, request: unknown, c: Context = context(), on = tool) =>
    on.run(h, c, request as GraphQuery);
  const names = (o: Outcome<GraphPage>) => o.data?.nodes.map((n) => n.key.split("/")[2]) ?? [];

  it("pages through everything once, and says when it is done", async () => {
    const h = testHost([]);
    const all = names(await ask(h, { limit: 100 }));
    const seen: unknown[] = [];
    let cursor: string | null = null;
    let count = 0;
    do {
      const page: Outcome<GraphPage> = await ask(h, {
        limit: 4,
        ...(cursor === null ? {} : { cursor }),
      });
      assert.equal(page.status, "ok");
      assert.equal(page.provenance.evidenceClass, "synthetic");
      seen.push(...names(page));
      cursor = page.nextCursor;
      count++;
    } while (cursor !== null);
    assert.deepEqual(seen, all);
    assert.equal(count, Math.ceil(all.length / 4));
  });

  it("filters by kind, name, relation and text", async () => {
    const h = testHost([]);
    assert.deepEqual(names(await ask(h, { kinds: ["r2_bucket"] })), ["assets"]);
    assert.deepEqual(names(await ask(h, { filter: "dlq" })), [
      "render-dlq",
      "unconfirmed-consumer.render-dlq",
    ]);
    assert.deepEqual(names(await ask(h, { query: "CONSUMER_UNCONF" })), [
      "unconfirmed-consumer.pin-jobs",
    ]);
    assert.deepEqual(names(await ask(h, { query: "dead_letters_to" })), [
      "render-dlq",
      "render-jobs",
    ]);
    assert.deepEqual(names(await ask(h, { query: ".*" })), []);
  });

  it("refuses a cursor that was changed or made for anything else", async () => {
    const h = testHost([]);
    const { nextCursor } = await ask(h, { limit: 2 });
    assert.ok(nextCursor !== null);
    const cursor = nextCursor;
    const flipped = cursor.slice(0, 20) + (cursor[20] === "A" ? "B" : "A") + cursor.slice(21);
    const drifted = graphOf(
      source({ edit: (_, t) => t.replace("max_retries = 3", "max_retries = 5") }),
    );
    const moved = testHost([]);
    moved.directory.revision = "grant-2";
    moved.authorizer.authorize = () =>
      Promise.resolve({ allowed: true, reason: "", policyRevision: "p", grantRevision: "grant-2" });
    assert.equal((await ask(h, { cursor })).status, "ok");
    const refused: Outcome<GraphPage>[] = [
      await ask(h, { cursor: flipped }),
      await ask(h, { cursor: "AAAA" }),
      await ask(h, { cursor, filter: "a" }),
      await ask(moved, { cursor }),
      await ask(h, { cursor }, context({ principalId: "agent:other" })),
      await ask(h, { cursor }, context(), toolFor(drifted)),
      await ask(h, { cursor }, context(), toolFor(g, localRead("inventory.test.other"))),
    ];
    for (const o of refused) {
      assert.equal(o.status, "denied");
      assert.equal(o.error.code, "cursor_invalid");
    }
  });

  it("refuses a caller without permission, a context from a caller, and another environment", async () => {
    const closed = testHost([]);
    closed.authorizer.rule = () => false;
    assert.equal((await ask(closed, {})).error?.code, "policy_denied");
    const broken = testHost([]);
    broken.authorizer.authorize = () => Promise.reject(new Error("down"));
    assert.equal((await ask(broken, {})).error?.code, "policy_denied");
    assert.equal((await ask(testHost([]), {}, { ...context() })).error?.code, "policy_denied");
    const elsewhere = context({ environment: "production" });
    assert.equal((await ask(testHost([]), {}, elsewhere)).error?.code, "policy_denied");
  });

  it("does not mention what the grant leaves out", async () => {
    const some = baseRows().filter((r) => ["main", "api", "render-jobs"].includes(r.ref.alias));
    const o = await ask(testHost([], some), { limit: 100 });
    assert.deepEqual(names(o).slice(0, 2), ["render-jobs", "api"]);
    const text = JSON.stringify(o);
    for (const hidden of ["capture", "catalogue", "pin-jobs", "sessions", "dlq", "demo-"]) {
      assert.ok(!text.includes(hidden), hidden);
    }
    const project = createContext({ ...context(), projectKey: "borealis" });
    const other = await ask(testHost([]), { limit: 100 }, project);
    assert.ok(other.data?.nodes.every((n) => n.ref === null && !n.key.includes("queue")));
  });

  it("says that a file could not be read, without naming it", async () => {
    const p = graphOf(source({ edit: (path, t) => (path.includes("capture") ? "name = [" : t) }));
    const o = await ask(testHost([]), {}, context(), toolFor(p));
    assert.equal(o.status, "partial");
    assert.deepEqual(o.provenance.coverage.missing, ["source files: unreadable_source"]);
  });

  it("refuses malformed input", async () => {
    for (const request of [
      null,
      [],
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { kinds: ["secret"] },
      { accountId: "x" },
      { filter: "../x" },
      { filter: "a%2Fb" },
      { query: "" },
      { scopeAlias: "Main" },
      { cursor: "not base64!" },
    ]) {
      const o = await ask(testHost([]), request);
      assert.equal(o.error?.code, "invalid_request", JSON.stringify(request));
    }
  });

  it("gives no answer when the grant changes while it works", async () => {
    const h = testHost([]);
    let calls = 0;
    h.authorizer.rule = () => ++calls === 1;
    const o = await ask(h, {});
    assert.equal(o.error?.code, "policy_denied");
    assert.equal(o.data, null);
  });
});
