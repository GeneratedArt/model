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
  type Page,
  QUEUES,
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
  // A match is counted and not listed.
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
    assert.deepEqual(queue.data?.nodes[0]?.attributes["consumers"], []);
    assert.equal(queue.data.nodes[1]?.origin, "source");
  });

  it("sends a known number of requests for a known inventory", async () => {
    const w = await refreshed();
    // Zones, Workers, D1, R2 and KV: 5. Each of 6 Workers: settings, schedules, routes, domains,
    // versions, deployments. Each of 3 queues: detail and consumers.
    assert.equal(w.host.client.sent.length, 5 + 6 * 6 + 3 * 2);
  });

  it("finds changed settings, targets and limits", async () => {
    const w = world();
    const listed = Object.keys(settings).map((id) => ({
      ...{ id, compatibility_date: id === "demo-api" ? "2024-01-01" : undefined },
    }));
    w.host.client.answers.set(`${A}/workers/scripts`, single(listed));
    setSettings(w.host, "demo-api", {
      compatibility_date: "2024-01-01",
      bindings: (settings["demo-api"]?.bindings ?? []).map((b) =>
        "bucket_name" in b ? { ...b, bucket_name: "not-ours" } : b,
      ),
    });
    setSettings(w.host, "demo-indexer", { bindings: [] });
    setQueue(w.host, 0, [
      { ...consumer, settings: { batch_size: 4, max_retries: 9, max_wait_time_ms: 10_000 } },
    ]);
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

  const route = "~/worker_route/api.example.test routes_to main/worker/api by";
  const zoneRoutes = `/zones/${ZONE}/workers/routes`;
  const routed = (value: string) =>
    source({
      edit: (path, t) => (path.includes("workers/api/") ? withRoutes(t, value) : t),
    });
  const withRoutes = (toml: string, value: string) =>
    toml.replace(
      /^name = .*$/m,
      (name) => `${name}
routes = [${value}]`,
    );

  it("looks for a route in its own zone, and by its whole pattern", async () => {
    const from = routed('{ pattern = "API.example.test/v1/*", zone_name = "example.test" }');
    const subject = `${route} api.example.test/v1/*`;
    const verdict = async (change: (w: World) => void) => {
      const w = world(from);
      change(w);
      return verdictOf(await compare(await refreshed(w)), subject);
    };
    const answer = (pattern: string) => (w: World) => {
      const found = [{ id: "r1", pattern, script: "demo-api" }];
      w.host.client.answers.set(zoneRoutes, single(found));
    };
    assert.deepEqual(await verdict(answer("api.example.test/v1/*")), undefined);
    assert.deepEqual(await verdict(answer("api.example.test/v2/*")), ["missing", null]);
    assert.deepEqual(
      await verdict((w) => w.host.client.answers.set(zoneRoutes, [{ error: "forbidden" }])),
      ["unknown", "not_read"],
    );
    assert.deepEqual(
      await verdict((w) => {
        w.host.directory.rows = w.host.directory.rows.filter((r) => r.ref.kind !== "zone");
      }),
      ["unknown", "not_read"],
    );
    const unnamed = world(routed('"api.example.test/v1/*"'));
    assert.deepEqual(verdictOf(await compare(await refreshed(unnamed)), subject), [
      "unknown",
      "not_read",
    ]);
  });

  it("looks for a custom domain among the domains", async () => {
    const from = routed('{ pattern = "api.example.test", custom_domain = true }');
    const domains = `${A}/workers/domains`;
    const verdict = async (page: Page) => {
      const w = world(from);
      w.host.client.answers.set(domains, [page]);
      return verdictOf(await compare(await refreshed(w)), `${route} custom_domain`);
    };
    const domain = { hostname: "api.example.test", service: "demo-api", zone_id: ZONE };
    assert.deepEqual(await verdict({ result: [domain] }), undefined);
    assert.deepEqual(await verdict({ result: [] }), ["missing", null]);
    assert.deepEqual(await verdict({ result: [], cut: true }), ["unknown", "not_read"]);
    const elsewhere = { ...domain, zone_id: "someone-elses-zone" };
    assert.deepEqual(await verdict({ result: [elsewhere] }), ["unknown", "not_read"]);
  });

  const bound = (name: string, type: string, more: object) => (w: World) => {
    setSettings(w.host, "demo-bot", {
      bindings: [...(settings["demo-bot"]?.bindings ?? []), { type, name, ...more }],
    });
  };

  it("does not call a binding orphaned that the repository names", async () => {
    const link = (text: string) =>
      source({ edit: (path, t) => (path.includes("bot") ? `${t}\n${text}\n` : t) });
    const service = '[[services]]\nbinding = "MAIL"\nservice = "demo-mail"';
    const mail = world(link(service), [...baseRows(), row("worker", "mail", "demo-mail")]);
    bound("MAIL", "service", { service: "demo-mail" })(mail);
    assert.deepEqual(
      verdictOf(await compare(await refreshed(mail)), "main/worker/bot binding MAIL"),
      ["unknown", "unsettled_end"],
    );
    // The repository names a bucket that is not granted, and the provider has another one there.
    const files = '[[r2_buckets]]\nbinding = "FILES"\nbucket_name = "not-ours"';
    const other = world(link(files));
    bound("FILES", "r2_bucket", { bucket_name: "demo-assets" })(other);
    assert.deepEqual(
      verdictOf(await compare(await refreshed(other)), "main/worker/bot binding FILES"),
      ["unknown", "not_granted"],
    );
    const plain = world();
    bound("FILES", "r2_bucket", { bucket_name: "demo-assets" })(plain);
    assert.deepEqual(
      verdictOf(await compare(await refreshed(plain)), "main/worker/bot binding FILES"),
      ["orphaned", null],
    );
  });

  it("does not call a consumer or a namespace missing that could not be read", async () => {
    const w = world();
    const consumers = `${A}/queues/${QUEUES[0] ?? ""}/consumers`;
    const subject = "main/queue/render-jobs consumed_by main/worker/capture";
    const other = { ...consumer, script_name: "demo-api" };
    w.host.client.answers.set(consumers, [{ result: [other], cut: true }]);
    assert.deepEqual(verdictOf(await compare(await refreshed(w)), subject), [
      "unknown",
      "not_read",
    ]);
    w.host.client.answers.set(consumers, single([other]));
    assert.deepEqual(verdictOf(await compare(await refreshed(w)), subject), ["missing", null]);

    const id = "dddd0000000000000000000000000001";
    const locks = '[durable_objects]\nbindings = [{ name = "LOCKS", class_name = "Locks" }]';
    const name = { name: "demo-bot.Locks" };
    const rows = [...baseRows(), row("durable_object_namespace", "locks", id, name)];
    const verdict = async (page: Page) => {
      const from = source({ edit: (p, t) => (p.includes("bot") ? `${t}\n${locks}\n` : t) });
      const d = world(from, rows);
      d.host.client.answers.set(`${A}/workers/durable_objects/namespaces`, [page]);
      return verdictOf(await compare(await refreshed(d)), "main/durable_object_namespace/locks");
    };
    const mine = { id, class: "Locks", script: "demo-bot" };
    assert.deepEqual(await verdict({ result: [mine] }), undefined);
    assert.deepEqual(await verdict({ result: [] }), ["missing", null]);
    assert.deepEqual(await verdict({ error: "not_found" }), ["unknown", "not_found"]);
    assert.deepEqual(await verdict({ result: [{ ...mine, use_sqlite: "yes" }] }), [
      "unknown",
      "malformed_response",
    ]);
  });

  it("gives no match while a field that the repository sets was not compared", async () => {
    const judged = async (change: (w: World) => void, subject = "main/worker/api") => {
      const w = world();
      change(w);
      const o = await compare(await refreshed(w));
      const found = o.data?.differences.find((d) => d.subject === subject);
      return [found?.verdict, found?.reason, found?.fields.map((f) => f.field).sort()];
    };
    const open = (...fields: string[]) => ["unknown", "not_compared", fields];
    const bindings = settings["demo-api"]?.bindings ?? [];
    const compatibility_flags = ["other_flag"];
    const unreadable = [...bindings, { type: "plain_text", name: 7 }];
    assert.deepEqual(
      await judged((w) => {
        setSettings(w.host, "demo-api", { compatibility_flags, bindings: unreadable });
      }),
      open("compatibilityFlags", "variables"),
    );
    assert.deepEqual(
      await judged((w) => {
        setSettings(w.host, "demo-api", { compatibility_flags });
      }),
      ["mismatch", null, ["compatibilityFlags"]],
    );
    // The list of Workers does not know the date either.
    const noDate = await judged((w) => {
      setSettings(w.host, "demo-api", { compatibility_date: undefined });
      w.host.client.answers.set(`${A}/workers/scripts`, single([{ id: "demo-api" }]));
    });
    assert.deepEqual(noDate, open("compatibilityDate"));
    // The list knows it, so settings without one take nothing away.
    const listed = (w: World) => {
      setSettings(w.host, "demo-api", { compatibility_date: undefined });
    };
    assert.deepEqual(await judged(listed), [undefined, undefined, undefined]);
    // The repository sets no variable here, and what the provider has cannot be read.
    const extra = [...(settings["demo-renderer"]?.bindings ?? []), { type: "plain_text", name: 7 }];
    assert.deepEqual(
      await judged((w) => {
        setSettings(w.host, "demo-renderer", { bindings: extra });
      }, "main/worker/renderer"),
      open("compatibilityFlags", "variables"),
    );

    const crons = (page: Page) => (w: World) => {
      w.host.client.answers.set(`${A}/workers/scripts/demo-indexer/schedules`, [page]);
    };
    const indexer = "main/worker/indexer";
    assert.deepEqual(await judged(crons({ error: "forbidden" }), indexer), open("crons"));
    assert.deepEqual(await judged(crons({ result: { schedules: [] } }), indexer), [
      "mismatch",
      null,
      ["crons"],
    ]);

    const link = "main/queue/render-jobs consumed_by main/worker/capture";
    const waits = (max_wait_time_ms?: number) => (w: World) => {
      const limits = { batch_size: 4, max_retries: 3, max_wait_time_ms };
      setQueue(w.host, 0, [{ ...consumer, settings: limits }]);
    };
    assert.deepEqual(await judged(waits(10_000), link), [undefined, undefined, undefined]);
    assert.deepEqual(await judged(waits(5000), link), ["mismatch", null, ["maxBatchTimeout"]]);
    assert.deepEqual(await judged(waits(), link), open("maxBatchTimeout"));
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

  it("does not trust an absence that is too old", async () => {
    const w = world();
    w.host.client.answers.set(`${A}/r2/buckets`, single({ buckets: [] }));
    setSettings(w.host, "demo-renderer", { bindings: [] });
    await refreshed(w);
    assert.equal((await compare(w)).data?.counts.missing, 2);
    w.host.clock.advance(21_600_000);
    const late = context({ deadline: "2026-01-01T07:00:00.000Z" });
    const o = await ask(w, w.tools.compareInventory, { baselineRef: "source" }, late);
    assert.deepEqual(
      [o.data?.counts.missing, o.data?.counts.orphaned, o.data?.counts.mismatch],
      [0, 0, 0],
    );
    assert.deepEqual(verdictOf(o, "main/r2_bucket/assets"), ["unknown", "stale"]);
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

  it("gives no match with a baseline that was not read whole", async () => {
    const api = "main/worker/api";
    const path = `${A}/workers/scripts/demo-api`;
    const bindings = settings["demo-api"]?.bindings ?? [];
    const cases: [string[], string, Page][] = [
      [
        ["compatibilityFlags", "variables"],
        `${path}/settings`,
        { result: { ...settings["demo-api"], bindings: [...bindings, { type: "json", name: 7 }] } },
      ],
      [["crons"], `${path}/schedules`, { error: "forbidden" }],
      [["inspect_worker_deployment"], `${path}/deployments`, { error: "forbidden" }],
      [["get_worker_configuration"], `${path}/settings`, { error: "forbidden" }],
      [["list_workers"], `${A}/workers/scripts`, { error: "forbidden" }],
    ];
    for (const [fields, broken, page] of cases) {
      const w = world();
      const good = w.host.client.answers.get(broken);
      assert.ok(good !== undefined, broken);
      w.host.client.answers.set(broken, [page]);
      const first = await w.inventory.refresh(w.host, context());
      const unread = async () => {
        const o = await compare(w, first);
        const found = o.data?.differences.find((d) => d.subject === api);
        assert.deepEqual([found?.verdict, found?.reason], ["unknown", "not_compared"], broken);
        const names = found?.fields.map((f) => f.field) ?? [];
        for (const field of fields) assert.ok(names.includes(field), `${field} in ${names.join()}`);
      };
      // Not read twice is not the same twice.
      w.host.clock.advance(1000);
      await refreshed(w);
      await unread();
      w.host.client.answers.set(broken, good);
      await refreshed(w);
      await unread();
      const whole = await w.inventory.refresh(w.host, context());
      assert.equal(verdictOf(await compare(w, whole), api), undefined);
    }
  });

  it("does not match a queue whose consumers were never read", async () => {
    const w = world();
    const path = `${A}/queues/${QUEUES[1] ?? ""}/consumers`;
    w.host.client.answers.set(path, [{ error: "forbidden" }]);
    const first = await w.inventory.refresh(w.host, context());
    w.host.clock.advance(1000);
    await refreshed(w);
    assert.deepEqual(verdictOf(await compare(w, first), "main/queue/render-dlq"), [
      "unknown",
      "not_compared",
    ]);
  });

  it("does not compare a version that it cannot name", async () => {
    const path = `${A}/workers/scripts/demo-api`;
    for (const list of [[{ error: "forbidden" } as const], single({ items: [] })]) {
      const w = world();
      w.host.client.answers.set(`${path}/versions`, list);
      const deploy = (version: string) => {
        const strategy = "percentage";
        const versions = [{ version_id: version, percentage: 100 }];
        const deployments = [{ id: "d1", created_on: "2026-01-01T00:00:00Z", strategy, versions }];
        w.host.client.answers.set(`${path}/deployments`, single({ deployments }));
      };
      deploy("11111111-aaaa-4aaa-8aaa-000000000001");
      const first = await w.inventory.refresh(w.host, context());
      deploy("11111111-aaaa-4aaa-8aaa-000000000002");
      w.host.clock.advance(1000);
      const o = await compare(await refreshed(w), first);
      const found = o.data?.differences.find((d) => d.subject === "main/worker/api");
      assert.deepEqual([found?.verdict, found?.reason], ["unknown", "not_compared"]);
      assert.deepEqual(
        found?.fields.map((f) => f.field),
        ["versions"],
      );
      const about = o.provenance.coverage.missing.filter((m) => m.includes("deployment api"));
      assert.equal(about.length, 1, about.join());
    }
  });

  it("does not match a link whose limits the provider left out", async () => {
    const w = world();
    const link = "main/queue/render-jobs consumed_by main/worker/capture";
    const { max_retries: _, ...limits } = consumer.settings;
    setQueue(w.host, 0, [{ ...consumer, settings: limits }]);
    const first = await w.inventory.refresh(w.host, context());
    w.host.clock.advance(1000);
    const o = await compare(await refreshed(w), first);
    const found = o.data?.differences.find((d) => d.subject === link);
    assert.deepEqual(
      [found?.reason, found?.fields],
      ["not_compared", [{ field: "maxRetries", baseline: null, current: null }]],
    );
  });

  it("does not call two values equal that it does not recognise", async () => {
    const w = world();
    const deploy = (strategy: string) => {
      const versions = [{ version_id: "v2", percentage: 100 }];
      const deployments = [{ id: "d1", created_on: "2026-01-01T00:00:00Z", strategy, versions }];
      w.host.client.answers.set(
        `${A}/workers/scripts/demo-api/deployments`,
        single({ deployments }),
      );
    };
    deploy("by-region");
    const first = await w.inventory.refresh(w.host, context());
    deploy("by-hour");
    w.host.clock.advance(1000);
    const o = await compare(await refreshed(w), first);
    const found = o.data?.differences.find((d) => d.subject === "main/worker/api");
    assert.deepEqual(
      [found?.reason, found?.fields],
      ["not_compared", [{ field: "traffic", baseline: null, current: null }]],
    );
  });

  it("does not count consumers in a list that was cut off", async () => {
    const w = world();
    const id = QUEUES[0] ?? "";
    w.host.client.answers.set(`${A}/queues/${id}`, single({ queue_id: id, producers: [] }));
    w.host.client.answers.set(`${A}/queues/${id}/consumers`, [{ result: [consumer], cut: true }]);
    const first = await w.inventory.refresh(w.host, context());
    w.host.clock.advance(1000);
    const o = await compare(await refreshed(w), first);
    const found = o.data?.differences.find((d) => d.subject === "main/queue/render-jobs");
    assert.deepEqual(
      found?.fields.filter((f) => f.field === "consumers"),
      [{ field: "consumers", baseline: null, current: null }],
    );
  });

  /** Reads the world twice, compares, and returns what it says about one subject. */
  const twice = async (w: World, subject: string, before: () => void, after: () => void) => {
    before();
    const first = await w.inventory.refresh(w.host, context());
    after();
    w.host.clock.advance(1000);
    const o = await compare(await refreshed(w), first);
    const found = o.data?.differences.find((d) => d.subject === subject);
    const fields = found?.fields.map((f) => f.field) ?? [];
    return found === undefined ? "match" : `${found.verdict} ${fields.join()}`.trim();
  };

  it("sees a change in everything that an adapter reports", async () => {
    const queue = "main/queue/render-jobs";
    const other = (change: object) => ({ ...consumer, ...change });
    const pull = (max_retries: number) => ({ type: "http_pull", settings: { max_retries } });
    const queues: [string, object[], object[], string][] = [
      [
        "a dead letter queue",
        [other({ dead_letter_queue: "" })],
        [other({})],
        "mismatch consumers",
      ],
      [
        "one that is not granted",
        [other({ dead_letter_queue: "" })],
        [other({ dead_letter_queue: "not-ours" })],
        "mismatch consumers",
      ],
      ["a pull consumer", [pull(3)], [pull(9)], "mismatch consumers"],
      [
        "strangers",
        [other({ script_name: "someone-elses-1" })],
        [other({ script_name: "someone-elses-2" })],
        "unknown consumers",
      ],
      ["order alone", [other({}), pull(3)], [pull(3), other({})], "unknown consumers"],
    ];
    for (const [about, before, after, expected] of queues) {
      const w = world();
      const got = await twice(
        w,
        queue,
        () => setQueue(w.host, 0, before),
        () => setQueue(w.host, 0, after),
      );
      assert.equal(got, expected, about);
    }
    const w = world();
    const set = (extra: object[]) => {
      const bindings = [...(settings["demo-api"]?.bindings ?? []), ...extra];
      setSettings(w.host, "demo-api", { bindings });
    };
    const events = { type: "analytics_engine", name: "EVENTS" };
    const got = await twice(
      w,
      "main/worker/api",
      () => set([]),
      () => set([events]),
    );
    assert.equal(got, "mismatch otherBindings");
    const stranger = (script: string) =>
      setQueue(w.host, 1, [], [{ type: "worker", script: `someone-elses-${script}` }]);
    assert.equal(
      await twice(
        w,
        "main/queue/render-dlq",
        () => stranger("a"),
        () => stranger("b"),
      ),
      "unknown producers",
    );
  });

  it("sees that a custom domain was turned off", async () => {
    const w = world();
    const set = (enabled: boolean) => {
      const domain = { hostname: "api.example.test", service: "demo-api", zone_id: ZONE, enabled };
      w.host.client.answers.set(`${A}/workers/domains`, single([domain]));
    };
    await twice(
      w,
      "",
      () => set(true),
      () => set(false),
    );
    const first = await w.inventory.refresh(w.host, context());
    set(true);
    const o = await compare(await refreshed(w), first);
    const [found, ...more] = o.data?.differences.filter((d) => d.verdict === "mismatch") ?? [];
    assert.equal(more.length, 0);
    assert.deepEqual(found?.fields, [{ field: "enabled", baseline: false, current: true }]);
  });

  it("sees a changed Access policy, and says that it cannot see for whom", async () => {
    const app = row("access_app", "admin", "33333333-aaaa-4aaa-8aaa-000000000003");
    const start = () => {
      const w = world(source(), [...baseRows(), app]);
      w.host.client.answers.set(`${A}/access/apps`, single([{ id: app.id, type: "self_hosted" }]));
      return w;
    };
    const set = (w: World, decision: string, include: object, more: Page[] = []) => {
      const policy = { decision, include: [include] };
      const path = `${A}/access/apps/${app.id}/policies`;
      w.host.client.answers.set(path, [...single([policy]), ...more]);
    };
    const mail = (name: string) => ({ email: { email: `${name}@example.test` } });
    const subject = "main/access_app/admin";
    const w = start();
    assert.equal(
      await twice(
        w,
        subject,
        () => set(w, "allow", mail("a")),
        () => set(w, "bypass", { everyone: {} }),
      ),
      "mismatch policies",
    );
    assert.equal(
      await twice(
        w,
        subject,
        () => set(w, "allow", mail("a")),
        () => set(w, "allow", mail("b")),
      ),
      "unknown conditions",
    );
    const cut: Page[] = [{ error: "forbidden" }];
    const partial = await twice(
      w,
      subject,
      () => set(w, "allow", mail("a"), cut),
      () => set(w, "allow", mail("a"), cut),
    );
    assert.equal(partial, "unknown policies,conditions");
    const lost = await twice(
      w,
      subject,
      () => {
        const policy = { decision: "allow", include: [mail("a")] };
        const path = `${A}/access/apps/${app.id}/policies`;
        w.host.client.answers.set(path, single([policy, { ...policy, decision: "deny" }]));
      },
      () => set(w, "allow", mail("a"), cut),
    );
    assert.equal(lost, "unknown policies,conditions");
    const unreadable = () => {
      const path = `${A}/access/apps/${app.id}/policies`;
      const policies = [
        { decision: "allow", include: [mail("a")] },
        { decision: "deny", include: 7 },
      ];
      w.host.client.answers.set(path, single(policies));
    };
    assert.equal(await twice(w, subject, unreadable, unreadable), "unknown policies,conditions");
    w.host.client.answers.set(`${A}/access/apps`, [{ error: "forbidden" }]);
    const typeless = await twice(
      w,
      subject,
      () => set(w, "allow", mail("a")),
      () => set(w, "bypass", { everyone: {} }),
    );
    assert.equal(typeless, "mismatch policies");
  });

  it("does not take a record for equal when nothing says when it changed", async () => {
    const id = "44444444aaaa4aaa8aaa000000000004";
    const record = row("dns_record", "www", id, { scope: "site-zone" });
    const w = world(source(), [...baseRows(), record]);
    const set = (content: string, modified_on?: string) => () => {
      const same = { id, name: "www.example.test", type: "A", proxied: true, ttl: 1 };
      const item = { ...same, content, modified_on };
      w.host.client.answers.set(`/zones/${ZONE}/dns_records`, single([item]));
    };
    const subject = "site-zone/dns_record/www";
    const [then, now] = ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"];
    const ask = (...[a, b]: (() => void)[]) => twice(w, subject, a ?? set(""), b ?? set(""));
    assert.equal(await ask(set("192.0.2.1"), set("192.0.2.2")), "unknown content");
    assert.equal(await ask(set("192.0.2.1", then), set("192.0.2.2", now)), "mismatch modifiedAt");
    assert.equal(await ask(set("192.0.2.1", then), set("192.0.2.1", then)), "match");
  });

  it("asks for the settings that a queue always has", async () => {
    const w = world();
    const id = QUEUES[1] ?? "";
    const bare = () =>
      w.host.client.answers.set(`${A}/queues/${id}`, single({ queue_id: id, producers: [] }));
    const got = await twice(w, "main/queue/render-dlq", bare, bare);
    assert.equal(got, "unknown deliveryPaused,retentionSeconds");
  });

  it("does not take part of the senders for all of them", async () => {
    const w = world();
    const id = QUEUES[1] ?? "";
    setQueue(w.host, 1, []);
    const [page] = single({
      ...{ queue_id: id, producers: [{ type: "worker", script: "demo-api" }] },
      ...{ producers_total_count: 5, consumers_total_count: 0 },
      settings: { delivery_paused: false, message_retention_period: 345_600 },
    });
    assert.ok(page !== undefined);
    const some = () => w.host.client.answers.set(`${A}/queues/${id}`, [page]);
    assert.equal(await twice(w, "main/queue/render-dlq", some, some), "unknown producers");
    const all = () =>
      setQueue(
        w.host,
        1,
        [],
        ["demo-api", "demo-bot"].map((script) => ({ type: "worker", script })),
      );
    assert.equal(await twice(w, "main/queue/render-dlq", all, some), "unknown producers");
  });

  it("does not take a Gateway rule for equal", async () => {
    const id = "55555555-aaaa-4aaa-8aaa-000000000005";
    const w = world(source(), [...baseRows(), row("gateway_rule", "block", id)]);
    const set = (traffic: string) => () => {
      const item = { id, action: "block", enabled: true, traffic };
      w.host.client.answers.set(`${A}/gateway/rules`, single([item]));
    };
    const subject = "main/gateway_rule/block";
    assert.equal(await twice(w, subject, set("a"), set("b")), "unknown conditions,settings");
    assert.equal(await twice(w, subject, set(""), set("")), "unknown conditions,settings");
  });

  it("takes the same handlers in another order for equal", async () => {
    const w = world();
    const set = (handlers: string[]) => () => {
      const listed = [{ id: "demo-api", compatibility_date: "2025-04-01", handlers }];
      w.host.client.answers.set(`${A}/workers/scripts`, single(listed));
    };
    const got = (a: string[], b: string[]) => twice(w, "main/worker/api", set(a), set(b));
    assert.equal(await got(["fetch", "queue"], ["queue", "fetch"]), "match");
    assert.equal(await got(["fetch"], ["queue", "fetch"]), "mismatch handlers");
  });

  it("takes a variable named unknown for a name", async () => {
    const w = world();
    const set = () => {
      const variable = { type: "plain_text", name: "unknown", text: "x" };
      const bindings = [...(settings["demo-api"]?.bindings ?? []), variable];
      setSettings(w.host, "demo-api", { bindings });
    };
    assert.equal(await twice(w, "main/worker/api", set, set), "match");
  });

  it("says that the repository was not read whole", async () => {
    const broken = source({ edit: (path, text) => (path.includes("indexer") ? "{" : text) });
    const o = await compare(await refreshed(world(broken)));
    assert.ok(o.provenance.coverage.missing.some((m) => m.startsWith("source files: ")));
    assert.equal(o.status, "partial");
    const w = world(broken);
    const first = await w.inventory.refresh(w.host, context());
    const { missing } = (await compare(w, first)).provenance.coverage;
    assert.deepEqual(missing, []);
  });

  it("believes neither of two tools that contradict each other", async () => {
    const w = world();
    const other = [{ id: "demo-api", compatibility_date: "2020-01-01" }];
    w.host.client.answers.set(`${A}/workers/scripts`, single(other));
    const o = await compare(await refreshed(w));
    const found = o.data?.differences.find((d) => d.subject === "main/worker/api");
    assert.deepEqual(
      [found?.reason, found?.fields],
      ["not_compared", [{ field: "compatibilityDate", baseline: "2025-04-01", current: null }]],
    );
    const first = await w.inventory.refresh(w.host, context());
    w.host.clock.advance(1000);
    await refreshed(w);
    assert.deepEqual(verdictOf(await compare(w, first), "main/worker/api"), [
      "unknown",
      "not_compared",
    ]);
  });

  it("does not match a Worker that had no deployment before", async () => {
    const w = world();
    const path = `${A}/workers/scripts/demo-api/deployments`;
    const served = w.host.client.answers.get(path);
    assert.ok(served !== undefined);
    w.host.client.answers.set(path, single({ deployments: [] }));
    const first = await w.inventory.refresh(w.host, context());
    w.host.client.answers.set(path, served);
    const o = await compare(await refreshed(w), first);
    const found = o.data?.differences.find((d) => d.subject === "main/worker/api");
    assert.deepEqual(found?.fields.map((f) => f.field).sort(), ["traffic", "versions"]);
  });

  it("keeps the refresh that began last, whichever ends last", async () => {
    const w = world();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { authorizer } = w.host;
    const authorize = authorizer.authorize.bind(authorizer);
    let first = true;
    authorizer.authorize = async (request) => {
      const wait = first;
      first = false;
      const answer = await authorize(request);
      if (wait) await held;
      return answer;
    };
    const slow = w.inventory.refresh(w.host, context());
    const newer = await w.inventory.refresh(w.host, context());
    setSettings(w.host, "demo-renderer", { bindings: [] });
    release();
    const older = await slow;
    assert.notEqual(older, newer);
    assert.equal((await compare(w)).data?.counts.missing, 0);
    assert.equal((await compare(w, older)).data?.counts.missing, 0);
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

it("classifies a binding with two observed targets as ambiguous drift", async () => {
  const w = world();
  const bindings = settings["demo-api"]?.bindings ?? [];
  setSettings(w.host, "demo-api", {
    bindings: [...bindings, { type: "kv_namespace", name: "ASSETS", namespace_id: SESSIONS }],
  });
  await w.inventory.refresh(w.host, context());
  const result = await compare(w);
  assert.deepEqual(verdictOf(result, "main/worker/api binding ASSETS"), [
    "unknown",
    "conflicting_relationships",
  ]);
});
