import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compileSchema, type Context, type Outcome, parseOutcome } from "@generatedart/cloudflare";
import type { Tool } from "@generatedart/cloudflare/inventory/graph";
import type { Comparison, Verdict } from "@generatedart/cloudflare/inventory/reconcile";
import {
  ACCOUNT,
  baseRows,
  context,
  D1,
  row,
  SESSIONS,
  single,
  source,
  ZONE,
} from "../graph/support.ts";
import { A, consumer, setQueue, setSettings, settings, type World, world } from "./world.ts";

const ask = async <I, O>(w: World, tool: Tool<I, O>, input: I, c: Context = context()) => {
  const sent = w.host.client.sent.length;
  const o = await tool.run(w.host, c, input);
  parseOutcome(o, compileSchema<Outcome<O>>(tool.outputSchema));
  assert.equal(w.host.client.sent.length, sent, "a local tool sent a request");
  const text = JSON.stringify(o);
  for (const hidden of [
    "canary-private-value",
    ACCOUNT,
    ZONE,
    D1,
    SESSIONS,
    "someone-elses",
    "not-ours",
  ]) {
    assert.ok(!text.includes(hidden), hidden);
  }
  return o;
};
const compare = (w: World, baselineRef = "source") =>
  ask(w, w.tools.compareInventory, { baselineRef });
const verdictOf = (
  o: Outcome<Comparison>,
  subject: string,
): [Verdict, string | null] | undefined => {
  const found = o.data?.differences.find((d) => d.subject === subject);
  return found && [found.verdict, found.reason];
};
const refreshed = async (w = world()): Promise<World> => {
  await w.inventory.refresh(w.host, context());
  return w;
};

describe("intended and observed", () => {
  it("agrees on API, render queue, capture and R2, and leaves the rest unknown", async () => {
    const w = await refreshed();
    const o = await compare(w);
    assert.equal(o.status, "ok", JSON.stringify(o.provenance.coverage));
    assert.deepEqual(
      [o.data.counts.mismatch, o.data.counts.missing, o.data.counts.orphaned],
      [0, 0, 0],
    );
    assert.ok(o.data.counts.match >= 27);
    assert.deepEqual(
      new Set(o.data.differences.map((d) => d.reason)),
      new Set([
        "not_observable",
        "baseline_incomplete",
        "consumer_unconfirmed",
        "dead_letter_unread",
        "no_deployment_configuration",
        "identity_from_environment",
      ]),
    );
    const api = await ask(w, w.tools.getResourceDetails, { resourceAlias: "api" });
    assert.deepEqual(
      api.data?.nodes.map((n) => [n.origin, n.state]),
      [
        ["provider", "observed"],
        ["source", "configured"],
      ],
    );
    assert.deepEqual(api.data.nodes[0]?.attributes["versions"], ["2: 100%"]);
    assert.deepEqual(
      api.data.issues.map((i) => i.code),
      ["release_unknown"],
    );
    const queue = await ask(w, w.tools.getResourceDetails, { resourceAlias: "pin-jobs" });
    assert.equal(queue.data?.nodes[0]?.attributes["consumers"], 0);
    assert.equal(queue.data.nodes[1]?.origin, "source");
  });

  it("sends a known number of requests for a known inventory", async () => {
    const w = await refreshed();
    // Zones, Workers, D1, R2 and KV: 5. Each of 6 Workers: settings, routes, domains, versions,
    // deployments. Each of 3 queues: detail and consumers.
    assert.equal(w.host.client.sent.length, 5 + 6 * 5 + 3 * 2);
  });

  it("finds changed settings, targets and limits", async () => {
    const w = world();
    setSettings(w.host, "demo-api", {
      compatibility_date: "2024-01-01",
      bindings: (settings["demo-api"]?.bindings ?? []).map((b) =>
        "bucket_name" in b ? { ...b, bucket_name: "not-ours" } : b,
      ),
    });
    setSettings(w.host, "demo-indexer", { bindings: [] });
    setQueue(w.host, 0, [{ ...consumer, settings: { batch_size: 4, max_retries: 9 } }]);
    setQueue(w.host, 2, [consumer]);
    const o = await compare(await refreshed(w));
    const details = o.data?.differences.find((d) => d.subject === "main/worker/api");
    assert.deepEqual(details?.fields, [
      { field: "compatibilityDate", baseline: "2025-04-01", current: "2024-01-01" },
    ]);
    assert.deepEqual(
      new Set(details.evidence.map((e) => e.origin)),
      new Set(["source", "provider"]),
    );
    assert.deepEqual(verdictOf(o, "main/worker/api binding ASSETS"), [
      "mismatch",
      "another_target",
    ]);
    assert.deepEqual(verdictOf(o, "main/worker/indexer binding DB"), ["missing", null]);
    const retries = o.data?.differences.find(
      (d) => d.subject === "main/queue/render-jobs consumed_by main/worker/capture",
    );
    assert.deepEqual(
      retries?.fields.map((f) => f.field),
      ["maxRetries"],
    );
    assert.deepEqual(verdictOf(o, "main/queue/pin-jobs consumed_by main/worker/capture"), [
      "orphaned",
      null,
    ]);
  });

  it("calls something missing only when a complete list lacks it", async () => {
    const w = world();
    w.host.client.answers.set(`${A}/r2/buckets`, single({ buckets: [] }));
    w.host.client.answers.set(`${A}/d1/database`, [{ error: "forbidden" }]);
    w.host.client.answers.set(`${A}/workers/scripts/demo-bot/settings`, [
      { error: "rate_limited" },
    ]);
    const o = await compare(await refreshed(w));
    assert.equal(o.status, "partial");
    assert.deepEqual(verdictOf(o, "main/r2_bucket/assets"), ["missing", null]);
    assert.deepEqual(verdictOf(o, "main/d1_database/catalogue"), ["unknown", "forbidden"]);
    assert.deepEqual(verdictOf(o, "main/worker/bot binding PIN_QUEUE"), ["unknown", "not_read"]);
    const { missing } = o.provenance.coverage;
    assert.ok(missing.includes("list_d1_databases in main: forbidden: not read"));
    assert.ok(missing.includes("get_worker_configuration bot: rate_limited: not read"));
    const bucket = await ask(w, w.tools.getResourceDetails, { resourceAlias: "assets" });
    assert.deepEqual(
      bucket.data?.nodes.map((n) => [n.state, n.reason]),
      [
        ["unknown", "not_listed"],
        ["configured", null],
      ],
    );
    const database = await ask(w, w.tools.getResourceDetails, { resourceAlias: "catalogue" });
    assert.deepEqual(
      database.data?.nodes.map((n) => [n.state, n.reason]),
      [
        ["unavailable", "forbidden"],
        ["configured", null],
      ],
    );
  });

  it("does not call a binding missing when the settings were cut off", async () => {
    const w = world();
    const path = `${A}/workers/scripts/demo-indexer/settings`;
    w.host.client.answers.set(path, [{ result: { bindings: [] }, cut: true }]);
    const o = await compare(await refreshed(w));
    assert.deepEqual(verdictOf(o, "main/worker/indexer binding DB"), ["unknown", "not_read"]);
  });

  it("calls something orphaned only when the repository was read completely", async () => {
    const rows = [...baseRows(), row("worker", "extra", "demo-extra")];
    const make = async (from = source()) => {
      const w = world(from, rows);
      const list = w.host.client.answers.get(`${A}/workers/scripts`);
      assert.ok(Array.isArray(list) && list[0] !== undefined && "result" in list[0]);
      const listed = list[0].result as object[];
      w.host.client.answers.set(`${A}/workers/scripts`, single([...listed, { id: "demo-extra" }]));
      setSettings(w.host, "demo-extra", { bindings: [] });
      return compare(await refreshed(w));
    };
    assert.deepEqual(verdictOf(await make(), "main/worker/extra"), ["orphaned", null]);
    const broken = source({ edit: (path, t) => (path.includes("bot") ? "name = [" : t) });
    assert.deepEqual(verdictOf(await make(broken), "main/worker/extra"), [
      "unknown",
      "baseline_incomplete",
    ]);
  });

  it("claims nothing about the provider before anybody has asked it", async () => {
    const w = world();
    const o = await compare(w);
    assert.equal(o.status, "partial");
    assert.deepEqual(
      [o.data.counts.match, o.data.counts.missing, o.data.counts.mismatch],
      [0, 0, 0],
    );
    const page = await ask(w, w.tools.listResources, { limit: 100 });
    assert.ok(page.data?.nodes.every((n) => n.state !== "observed"));
    assert.deepEqual(page.provenance.coverage.missing, [
      "provider: not read under the current grant",
    ]);
  });

  it("stops trusting an observation that is too old", async () => {
    const w = await refreshed();
    w.host.clock.advance(900_001);
    const late = context({ deadline: "2026-01-01T01:00:00.000Z" });
    const o = await ask(w, w.tools.compareInventory, { baselineRef: "source" }, late);
    assert.equal(o.data?.counts.match, 0);
    assert.deepEqual(verdictOf(o, "main/worker/api"), ["unknown", "stale"]);
  });
});

describe("snapshots", () => {
  it("gives equal facts one digest, and compares with an earlier one", async () => {
    const w = world();
    const first = await w.inventory.refresh(w.host, context());
    w.host.clock.advance(1000);
    assert.equal(await w.inventory.refresh(w.host, context()), first);
    setSettings(w.host, "demo-renderer", { bindings: [] });
    const second = await w.inventory.refresh(w.host, context());
    assert.notEqual(second, first);
    const o = await compare(w, first);
    assert.deepEqual(
      o.data?.differences.filter((d) => d.verdict !== "unknown").map((d) => [d.subject, d.verdict]),
      [["main/worker/renderer binding ASSETS", "missing"]],
    );
    const same = await compare(w, second);
    assert.deepEqual([same.data?.counts.missing, same.data?.counts.mismatch], [0, 0]);
  });

  it("forgets everything when the grant changes", async () => {
    const w = world();
    const digest = await w.inventory.refresh(w.host, context());
    w.host.directory.revision = "grant-2";
    w.host.authorizer.authorize = () =>
      Promise.resolve({ allowed: true, reason: "", policyRevision: "p", grantRevision: "grant-2" });
    assert.equal((await compare(w, digest)).error?.code, "stale_state");
    const page = await ask(w, w.tools.listResources, {});
    assert.ok(page.data?.nodes.every((n) => n.origin === "source"));
    await refreshed(w);
    assert.equal((await compare(w, digest)).error?.code, "stale_state");
  });

  it("throws away an inventory that spans two grants", async () => {
    const w = world();
    w.host.client.before = () => {
      if (w.host.client.sent.length === 10) w.host.directory.revision = "grant-2";
    };
    await assert.rejects(w.inventory.refresh(w.host, context()), /stale_state/);
    await assert.rejects(
      w.inventory.refresh(w.host, context({ projectKey: "borealis" })),
      /policy_denied/,
    );
  });

  it("shows no caller what another one read", async () => {
    const w = world();
    const digest = await w.inventory.refresh(w.host, context());
    const other = context({ principalId: "agent:other" });
    const o = await ask(w, w.tools.compareInventory, { baselineRef: digest }, other);
    assert.equal(o.error?.code, "stale_state");
    const never = await ask(
      w,
      w.tools.compareInventory,
      { baselineRef: `sha256:${"0".repeat(64)}` },
      other,
    );
    assert.deepEqual(o.error, never.error);
    const page = await ask(w, w.tools.listResources, {}, other);
    assert.ok(page.data?.nodes.every((n) => n.origin === "source"));
    const foreign = context({ projectKey: "borealis" });
    const refused = [
      await ask(w, w.tools.listResources, {}, foreign),
      await ask(w, w.tools.searchResources, { query: "api" }, foreign),
      await ask(w, w.tools.compareInventory, { baselineRef: "source" }, foreign),
      await ask(w, w.tools.getResourceDetails, { resourceAlias: "api" }, foreign),
    ];
    for (const one of refused) {
      assert.equal(one.error?.code, "policy_denied");
      assert.equal(one.data, null);
    }
  });
});

describe("list, search and details", () => {
  it("pages through both sides once", async () => {
    const w = await refreshed();
    const keys: string[] = [];
    let cursor: string | null = null;
    do {
      const asked: object = { limit: 7, ...(cursor === null ? {} : { cursor }) };
      const o: Awaited<ReturnType<typeof w.tools.listResources.run>> = await ask(
        w,
        w.tools.listResources,
        asked,
      );
      assert.equal(o.status, "ok");
      keys.push(...o.data.nodes.map((n) => `${n.origin} ${n.key}`));
      cursor = o.nextCursor;
    } while (cursor !== null);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(
      keys.includes("source main/queue/pin-jobs") && keys.includes("provider main/queue/pin-jobs"),
    );
  });

  it("searches by relation and state reason", async () => {
    const w = await refreshed();
    const o = await ask(w, w.tools.searchResources, { query: "consumer_unconfirmed" });
    assert.deepEqual(
      o.data?.nodes.map((n) => n.key),
      ["~/worker/unconfirmed-consumer.pin-jobs"],
    );
    const by = await ask(w, w.tools.searchResources, { query: "PIN_QUEUE", kinds: ["worker"] });
    assert.deepEqual([...new Set(by.data?.nodes.map((n) => n.ref?.alias))], ["api", "bot"]);
  });

  it("ends a cursor when the inventory changes", async () => {
    const w = await refreshed();
    const { nextCursor: cursor } = await ask(w, w.tools.listResources, { limit: 2 });
    assert.ok(cursor !== null);
    setSettings(w.host, "demo-renderer", { bindings: [] });
    await refreshed(w);
    assert.equal(
      (await ask(w, w.tools.listResources, { limit: 2, cursor })).error?.code,
      "cursor_invalid",
    );
  });

  it("does not choose between kinds, and does not tell hidden from absent", async () => {
    const rows = [...baseRows(), row("r2_bucket", "api", "demo-api-bucket")];
    const w = await refreshed(world(source(), rows));
    const two = await ask(w, w.tools.getResourceDetails, { resourceAlias: "api" });
    assert.equal(two.error?.code, "invalid_request");
    const one = await ask(w, w.tools.getResourceDetails, {
      resourceAlias: "api",
      kind: "worker",
      includeEdges: false,
    });
    assert.deepEqual([one.data?.nodes.length, one.data?.edges.length], [2, 0]);
    const none = await ask(w, w.tools.getResourceDetails, { resourceAlias: "nothing" });
    assert.equal(none.error?.code, "policy_denied");
    const fewer = baseRows().filter((r) => r.ref.alias !== "capture");
    const hidden = world(source(), fewer);
    await refreshed(hidden);
    const gone = await ask(hidden, hidden.tools.getResourceDetails, { resourceAlias: "capture" });
    assert.deepEqual(gone.error, none.error);
    const text = JSON.stringify(await compare(hidden));
    assert.ok(!text.includes("capture"));
  });
});
