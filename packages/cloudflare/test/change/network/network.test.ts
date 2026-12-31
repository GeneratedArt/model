import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConnectorError, type ErrorCode, type ResourceRef } from "@generatedart/cloudflare";
import { fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import {
  networkKinds,
  valuesOf,
  type NetworkPolicy,
} from "@generatedart/cloudflare/change/network";
import { FixtureCloud, setup, ZONE_ID } from "../support/cloud.ts";
import { matchBaseline } from "../../core/fixtures/baseline.ts";
import { tally } from "../support/baseline.ts";

type Item = Record<string, unknown>;
const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);
const hex = (n: number) => n.toString(16).padStart(32, "0");
const ref = (kind: ResourceRef["kind"], alias: string) => fixtureRef({ kind, alias });

const api = ref("dns_record", "api-a");
const www = ref("dns_record", "www-cname");
const proof = ref("dns_record", "proof-txt");
const route = ref("worker_route", "api-route");
const domain = ref("worker_domain", "app-domain");
const ssl = ref("zone_setting", "tls-mode");
const firewall = ref("ruleset", "firewall");
const access = ref("access_policy", "team-only");
const shield = ref("api_shield", "sessions");

const RULE = { action: "block", expression: '(http.request.uri.path eq "/x")', description: "x" };
const POLICY: NetworkPolicy = {
  salt: "canary-salt-0123456789-0123456789",
  records: [
    { ref: api, label: "api", type: "A" },
    { ref: www, label: "www", type: "CNAME" },
    { ref: proof, label: "_proof", type: "TXT" },
  ],
  targets: [
    { alias: "origin", type: "A", value: "93.184.216.34" },
    { alias: "spare", type: "A", value: "93.184.216.35" },
    { alias: "pages", type: "CNAME", value: "site.pages.example" },
    { alias: "itself", type: "CNAME", value: "www.atlas.example" },
    { alias: "token", type: "TXT", value: "proof=1" },
  ],
  routes: [{ ref: route, label: "api", path: "/v1/*", account: "main" }],
  domains: [{ ref: domain, label: "app", zone: "main" }],
  audiences: [
    { alias: "team", type: "email_domain", value: "atlas.example" },
    { alias: "guest", type: "email", value: "canary-guest@atlas.example" },
    { alias: "office", type: "ip", value: "93.184.216.0/24" },
    { alias: "admins", type: "group", value: "11111111-2222-4333-8444-555555555555" },
  ],
  wafRules: [
    { alias: "no-x", ...RULE, action: "block" },
    { alias: "watch", ...RULE, action: "log" },
  ],
};

const record = (id: number, name: string, type: string, content: string, proxied = true) => ({
  ...{ id: hex(id), name, type, content, proxied, ttl: proxied ? 1 : 300 },
});

const share = (id: string, percentage = 100) => [{ version_id: id, percentage }];

/** With `from`, another process that has the same provider and journal but another policy. */
function world(
  policy = POLICY,
  journal = ":memory:",
  from?: { cloud: FixtureCloud; state: ReturnType<typeof provider>["state"] },
) {
  const { cloud, state } = from ?? provider();
  const w = setup(networkKinds(policy), cloud, { journal });
  const app = ref("access_app", "studio");
  const second = fixtureRef({ kind: "zone", alias: "second", scopeAlias: "second" });
  const elsewhere = fixtureRef({ kind: "account", alias: "second", scopeAlias: "second" });
  w.directory
    .add("atlas", api, "dns_record_id", hex(1))
    .add("atlas", route, "route_id", hex(21))
    .add("atlas", ref("worker", "api"), "script_name", "api")
    .add("atlas", ref("worker", "web"), "script_name", "web")
    .add("atlas", ref("worker_version", "api-v2"), "version_id", hex(60), ref("worker", "api"))
    .add("atlas", ref("worker_version", "api-v1"), "version_id", hex(61), ref("worker", "api"))
    .add("atlas", ssl, "setting_id", "ssl")
    .add("atlas", firewall, "ruleset_id", hex(30))
    .add("atlas", app, "app_id", hex(41))
    .add("atlas", access, "policy_id", hex(40), app)
    // Granted as well, so only the plan can tell that they are not the ones that were approved.
    .add("atlas", second, "zone_id", hex(50))
    .add("atlas", elsewhere, "account_id", hex(51))
    .add("atlas", { ...ref("worker", "api"), scopeAlias: "second" }, "script_name", "api");
  return { ...w, state };
}

function provider() {
  const state = {
    records: [record(1, "api.atlas.example", "A", "93.184.216.34")] as Item[],
    routes: [{ id: hex(20), pattern: "*.other.example/*", script: "web" }] as Item[],
    domains: [] as Item[],
    deployed: true,
    served: share(hex(60)),
    setting: { id: "ssl", value: "full" } as Item,
    ruleset: {
      ...{ id: hex(30), kind: "zone", phase: "http_request_firewall_custom", version: "7" },
      rules: [{ ref: "theirs", action: "skip", expression: "(a eq b)", enabled: true }],
    } as Item & { rules: Item[] },
    access: {
      ...{ id: hex(40), name: "canary-policy-name", decision: "allow", precedence: 1 },
      include: [
        { email_domain: { domain: "atlas.example" } },
        { email: { email: "canary-guest@atlas.example" } },
      ],
      ...{ exclude: [], require: [], reusable: false, approval_groups: [] },
    } as Item,
    identifiers: [{ type: "header", name: "authorization" }] as Item[],
  };
  const [A, Z] = ["/accounts/*", "/zones/*"];
  const put =
    (list: Item[], id: number) =>
    ({ body }: { body: Item }) => {
      list.push({ ...body, id: hex(id) });
      return {};
    };
  const cloud = new FixtureCloud({
    [`GET ${Z}`]: () => ({ id: ZONE_ID, name: "atlas.example" }),
    [`GET ${Z}/dns_records`]: ({ query }) =>
      state.records.filter(({ name }) => name === query.get("name.exact")),
    [`POST ${Z}/dns_records`]: put(state.records, 9),
    [`PATCH ${Z}/dns_records/*`]: ({ match, body }) => {
      Object.assign(state.records.find(({ id }) => id === match[1]) ?? {}, body);
      return {};
    },
    [`GET ${Z}/workers/routes`]: () => state.routes,
    [`POST ${Z}/workers/routes`]: put(state.routes, 21),
    [`PUT ${Z}/workers/routes/*`]: ({ match, body }) => {
      Object.assign(state.routes.find(({ id }) => id === match[1]) ?? {}, body);
      return {};
    },
    [`GET ${A}/workers/domains`]: ({ query }) =>
      state.domains.filter(({ hostname }) => hostname === query.get("hostname")),
    [`PUT ${A}/workers/domains`]: ({ body }) => {
      state.domains = [{ ...(body as Item), id: hex(25) }];
      return {};
    },
    [`GET ${A}/workers/scripts/*/deployments`]: () => ({
      deployments: state.deployed
        ? [
            { id: hex(49), created_on: "2025-12-01T00:00:00Z", versions: share(hex(61)) },
            { id: hex(50), created_on: "2026-01-01T00:00:00Z", versions: state.served },
          ]
        : [],
    }),
    [`GET ${Z}/settings/*`]: () => state.setting,
    [`PATCH ${Z}/settings/*`]: ({ body }) => Object.assign(state.setting, body),
    [`GET ${Z}/rulesets/*`]: () => state.ruleset,
    [`POST ${Z}/rulesets/*/rules`]: ({ body }) => {
      state.ruleset.rules.push(body);
      state.ruleset["version"] = String(Number(state.ruleset["version"]) + 1);
      return {};
    },
    [`GET ${A}/access/apps/*/policies/*`]: () => state.access,
    [`PUT ${A}/access/apps/*/policies/*`]: ({ body }) => {
      state.access = { id: hex(40), ...(body as Item) };
      return {};
    },
    [`GET ${Z}/api_gateway/configuration`]: () => ({ auth_id_characteristics: state.identifiers }),
    [`PUT ${Z}/api_gateway/configuration`]: ({ body }) => {
      state.identifiers = (body as { auth_id_characteristics: Item[] }).auth_id_characteristics;
      return {};
    },
  });
  return { cloud, state };
}
type W = ReturnType<typeof world>;
type Case = [string, ErrorCode, RegExp, (w: W) => unknown, ResourceRef, Item];

async function refuses(kind: string, cases: readonly Case[]) {
  for (const [name, expected, reason, prepare, target, spec] of cases) {
    const w = world();
    prepare(w);
    await assert.rejects(w.plan(kind, target, spec as never), code(expected, reason), name);
    assert.deepEqual(w.cloud.changes, [], name);
  }
}
const nothing = () => null;

void test("a record is moved to another target and back", async () => {
  const w = world();
  w.state.routes.push({ id: hex(21), pattern: "api.atlas.example/v1/*", script: "api" });
  const spec = { pointsTo: "spare", ttl: 1, proxied: true };
  const stored = await w.plan("dns.record", api, spec);
  assert.equal(stored.plan.risk, "HIGH");
  const [step] = stored.plan.steps;
  assert.equal(step?.recoverability, "reversible");
  assert.deepEqual(step.differences, [{ path: "/pointsTo", before: "origin", after: "spare" }]);
  assert.deepEqual(stored.plan.impact.notes, [
    "resolvers may give the old answer for 300 seconds",
    "1 Worker routes match this name",
    "the origin must accept the zone's TLS mode",
  ]);
  const text = JSON.stringify(stored.plan);
  assert.ok(!text.includes("93.184") && !text.includes("atlas.example"));
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.equal(w.state.records[0]?.["content"], "93.184.216.35");
  await assert.rejects(w.plan("dns.record", api, spec), code("invalid_request", /already/));
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.equal(w.state.records[0]["content"], "93.184.216.34");
});

void test("an entry that was edited after the approval is not sent", async () => {
  const edit = <T extends { alias: string }>(list: readonly T[], alias: string, value: string) =>
    list.map((one) => (one.alias === alias ? { ...one, value } : one));
  const [first, ...records] = POLICY.records;
  const [path] = POLICY.routes;
  const [name] = POLICY.domains;
  assert.ok(first && path && name);
  const spare = { pointsTo: "spare", ttl: 1, proxied: true };
  const some = { include: ["team"], exclude: ["guest"], require: ["office"] };
  const cases: [string, ResourceRef, Item, Partial<NetworkPolicy>][] = [
    [
      ...(["dns.record", api, spare] as const),
      { targets: edit(POLICY.targets, "spare", "93.184.216.77") },
    ],
    [
      ...(["access.policy", access, some] as const),
      { audiences: edit(POLICY.audiences, "office", "93.184.0.0/16") },
    ],
    ["worker.route", route, { worker: "api" }, { routes: [{ ...path, path: "/*" }] }],
    ["worker.domain", domain, { worker: "api" }, { domains: [{ ...name, label: "shop" }] }],
    // The same label in another zone is another hostname.
    ["worker.domain", domain, { worker: "api" }, { domains: [{ ...name, zone: "second" }] }],
    ["worker.route", route, { worker: "api" }, { routes: [{ ...path, account: "second" }] }],
    [
      ...(["waf.rule", firewall, { rule: "no-x" }] as const),
      {
        wafRules: POLICY.wafRules.map((one) => ({
          ...one,
          expression: '(http.request.uri.path eq "/y")',
        })),
      },
    ],
    [
      ...(["dns.record", proof, { pointsTo: "token", ttl: 300, proxied: false }] as const),
      {
        records: [
          first,
          ...records.map((one) => (one.ref === proof ? { ...one, label: "x" } : one)),
        ],
      },
    ],
  ];
  for (const [kind, target, spec, change] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "plans-"));
    try {
      const journal = join(dir, "plans.db");
      const w = world(POLICY, journal);
      const stored = await w.plan(kind, target, spec as never);
      const edited = { ...POLICY, ...change };
      const other = world(edited, journal, w);
      if (kind === "waf.rule") {
        // The plan holds the rule itself, so the state tells before the approval is used.
        await assert.rejects(other.run(stored), code("stale_state"));
      } else if (change.domains?.[0]?.zone === "second") {
        await assert.rejects(other.run(stored), code("malformed_response", /another zone/));
      } else {
        const receipt = await other.run(stored);
        assert.equal(receipt.status, "failed", kind);
        assert.match(receipt.reason ?? "", /stale_state/, kind);
      }
      assert.deepEqual(w.cloud.changes, [], kind);
      if (change.targets !== undefined || change.audiences !== undefined) {
        assert.throws(() => valuesOf(edited, stored.plan), code("plan_mismatch"));
      }
      const same = await w.plan(kind, target, spec as never);
      assert.equal((await world(POLICY, journal, w).run(same)).status, "succeeded", kind);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

void test("an approver can see what the aliases in a plan stand for", async () => {
  const w = world();
  const { plan } = await w.plan("dns.record", api, { pointsTo: "spare", ttl: 1, proxied: true });
  assert.deepEqual(valuesOf(POLICY, plan), [{ alias: "spare", type: "A", value: "93.184.216.35" }]);
  const spec = { include: ["team"], exclude: [], require: ["office"] };
  const restrict = await w.plan("access.policy", access, spec);
  assert.deepEqual(
    valuesOf(POLICY, restrict.plan).map(({ alias }) => alias),
    ["team", "office"],
  );
  assert.ok(!JSON.stringify([plan, restrict.plan]).includes("canary-salt"));
  // The digest depends on the salt, so it cannot be found by trying every address.
  assert.throws(() => valuesOf({ ...POLICY, salt: "x".repeat(32) }, plan), code("plan_mismatch"));
});

void test("a record without the proxy says that its target becomes visible", async () => {
  const w = world();
  w.state.records = [];
  const spec = { pointsTo: "origin", ttl: 300, proxied: false };
  const open = await w.plan("dns.record", api, spec);
  assert.match(open.plan.impact.notes.join(), /without the zone's protection/);
  assert.equal(open.plan.risk, "HIGH");
  const text = await w.plan("dns.record", proof, { ...spec, pointsTo: "token" });
  assert.doesNotMatch(text.plan.impact.notes.join(), /protection/);
  // Going back from a proxied record to one without publishes the target again.
  w.state.records = [record(1, "api.atlas.example", "A", "93.184.216.34", false)];
  const close = await w.plan("dns.record", api, { ...spec, ttl: 1, proxied: true });
  assert.doesNotMatch(close.plan.impact.notes.join(), /protection/);
  assert.equal((await w.run(close)).status, "succeeded");
  const back = await w.recover(close.ref);
  assert.match(back.plan.impact.notes.join(), /without the zone's protection/);
});

void test("records are created once, also when the answer is lost", async () => {
  for (const [target, pointsTo, content] of [
    [www, "pages", "site.pages.example"],
    [proof, "token", "proof=1"],
  ] as const) {
    const w = world();
    const stored = await w.plan("dns.record", target, { pointsTo, ttl: 300, proxied: false });
    w.cloud.faults.push({ on: "POST", kind: "lost_after" });
    assert.equal((await w.run(stored)).status, "succeeded");
    assert.equal(w.state.records.length, 2);
    assert.equal(w.state.records[1]?.["content"], content);
    await assert.rejects(w.recover(stored.ref), code("conflict", /cannot be undone/));
    // It has no granted ID yet.
    const next = { pointsTo, ttl: 60, proxied: false };
    await assert.rejects(w.plan("dns.record", target, next), code("policy_denied", /granted one/));
  }
});

void test("a record that would break something is refused", async () => {
  const spec = { pointsTo: "spare", ttl: 1, proxied: true };
  const cname = { pointsTo: "pages", ttl: 300, proxied: false };
  const at =
    (name: string, type: string, content = "x") =>
    (w: W) =>
      w.state.records.push(record(5, name, type, content));
  await refuses("dns.record", [
    ["name taken by another type", "conflict", /CNAME/, at("www.atlas.example", "TXT"), www, cname],
    ["CNAME already there", "conflict", /CNAME/, at("api.atlas.example", "CNAME"), api, spec],
    ["two of the same", "conflict", /several/, at("api.atlas.example", "A"), api, spec],
    ["delegated", "conflict", /delegated/, at("api.atlas.example", "NS"), api, spec],
    ["to itself", "invalid_request", /itself/, nothing, www, { ...cname, pointsTo: "itself" }],
    [
      "target of another type",
      "invalid_request",
      /type A/,
      nothing,
      api,
      { ...spec, pointsTo: "pages" },
    ],
    ["unknown target", "policy_denied", /alias/, nothing, api, { ...spec, pointsTo: "evil" }],
    [
      "unknown record",
      "policy_denied",
      /network policy/,
      nothing,
      ref("dns_record", "other"),
      spec,
    ],
    ["proxied TXT", "invalid_request", /TXT/, nothing, proof, { ...spec, pointsTo: "token" }],
    ["TTL of a proxied record", "invalid_request", /TTL/, nothing, api, { ...spec, ttl: 60 }],
    ["odd TTL", "invalid_request", /./, nothing, api, { ...spec, ttl: 61 }],
    ["address in the request", "invalid_request", /./, nothing, api, { ...spec, value: "1.2.3.4" }],
    ["origin published", "policy_denied", /origin/, nothing, api, { ...spec, proxied: false }],
    [
      "present target unknown",
      "conflict",
      /restored/,
      (w) => Object.assign(w.state.records[0] ?? {}, { content: "93.184.216.99" }),
      ...([api, spec] as const),
    ],
    [
      "route without proxy",
      "conflict",
      /proxied/,
      (w) => w.state.routes.push({ pattern: "*atlas.example/*" }),
      ...([www, cname] as const),
    ],
  ]);
});

void test("what the plan found around its target must still hold when it is sent", async () => {
  const move = { pointsTo: "spare", ttl: 1, proxied: true };
  const cname = { pointsTo: "pages", ttl: 300, proxied: false };
  const appears = (name: string, type: string) => (w: W) =>
    w.state.records.push(record(5, name, type, "x"));
  const routed = (w: W) =>
    w.state.routes.push({ id: hex(21), pattern: "api.atlas.example/v1/*", script: "web" });
  const attached = (w: W) =>
    w.state.domains.push({ id: hex(25), hostname: "app.atlas.example", service: "web" });
  const undeployed = (w: W) => (w.state.deployed = false);
  const to = { worker: "api" };
  const cases: [
    string,
    ErrorCode,
    RegExp,
    string,
    ResourceRef,
    Item,
    (w: W) => unknown,
    ((w: W) => unknown)?,
  ][] = [
    [
      "a CNAME",
      "conflict",
      /CNAME/,
      "dns.record",
      api,
      move,
      appears("api.atlas.example", "CNAME"),
    ],
    ["a TXT", "conflict", /CNAME/, "dns.record", www, cname, appears("www.atlas.example", "TXT")],
    [
      "a delegation",
      "conflict",
      /delegated/,
      "dns.record",
      api,
      move,
      appears("api.atlas.example", "NS"),
    ],
    [
      ...(["a route", "conflict", /proxied/, "dns.record", www, cname] as const),
      (w) => w.state.routes.push({ pattern: "*atlas.example/*" }),
    ],
    [
      ...(["another record", "policy_denied", /granted one/, "dns.record", api, move] as const),
      (w) => Object.assign(w.state.records[0] ?? {}, { id: hex(7) }),
    ],
    ["no record", "conflict", /proxied/, "worker.route", route, to, (w) => (w.state.records = [])],
    ["no Worker", "conflict", /deployed/, "worker.route", route, to, undeployed],
    ["moved, no Worker", "conflict", /deployed/, "worker.route", route, to, undeployed, routed],
    [
      ...(["another route", "policy_denied", /granted one/, "worker.route", route, to] as const),
      (w) => Object.assign(w.state.routes[1] ?? {}, { id: hex(22) }),
      routed,
    ],
    [
      "a record",
      "conflict",
      /DNS records/,
      "worker.domain",
      domain,
      to,
      appears("app.atlas.example", "A"),
    ],
    ["no Worker", "conflict", /deployed/, "worker.domain", domain, to, undeployed],
    ["moved, no Worker", "conflict", /deployed/, "worker.domain", domain, to, undeployed, attached],
  ];
  for (const [what, expected, reason, kind, target, spec, change, prepare] of cases) {
    const name = `${kind}: ${what}`;
    const w = world();
    prepare?.(w);
    const stored = await w.plan(kind, target, spec as never);
    const { digest } = stored.plan;
    const isCurrent = () => w.clock.drive(w.planner.planIsCurrent(w.context(), digest));
    assert.equal(await isCurrent(), true, name);
    change(w);
    if (expected === "conflict") assert.equal(await isCurrent(), false, name);
    let asked = 0;
    w.approvals.onAsk = () => (asked += 1);
    await assert.rejects(w.run(stored), code(expected, reason), name);
    assert.deepEqual(w.cloud.changes, [], name);
    assert.equal(asked, 0, name);
  }
  // The record that the provider made for a domain is no reason against moving it.
  const w = world();
  attached(w);
  appears("app.atlas.example", "AAAA")(w);
  const stored = await w.plan("worker.domain", domain, to);
  assert.equal((await w.run(stored)).status, "succeeded");
});

void test("a proxy that was turned off meanwhile makes the plan stale", async () => {
  const w = world();
  const stored = await w.plan("dns.record", api, { pointsTo: "spare", ttl: 1, proxied: true });
  Object.assign(w.state.records[0] ?? {}, { proxied: false });
  await assert.rejects(w.run(stored), code("stale_state"));
  assert.deepEqual(w.cloud.changes, []);
});

void test("a change that did not arrive or was changed again is not reported as done", async () => {
  const spec = { pointsTo: "spare", ttl: 1, proxied: true };
  const w = world();
  const stored = await w.plan("dns.record", api, spec);
  w.cloud.faults.push({ on: "PATCH", kind: "lost_before" });
  assert.equal((await w.run(stored)).status, "unknown");

  // The provider says yes and changes nothing.
  const u = world();
  const ignored = await u.plan("dns.record", api, spec);
  const run = () => Object.assign(u.state.records[0] ?? {}, { id: "moved" });
  u.cloud.faults.push({ on: "PATCH", kind: "run", run });
  assert.notEqual((await u.run(ignored)).status, "succeeded");
  assert.equal(u.cloud.changes.length, 1);

  const v = world();
  const done = await v.plan("dns.record", api, spec);
  assert.equal((await v.run(done)).status, "succeeded");
  Object.assign(v.state.records[0] ?? {}, { content: "93.184.216.99" });
  await assert.rejects(v.recover(done.ref), code("stale_state"));
});

void test("a route is created, moved to another Worker and moved back", async () => {
  const w = world();
  const stored = await w.plan("worker.route", route, { worker: "api" });
  assert.equal((await w.run(stored)).status, "succeeded");
  const expected = { id: hex(21), pattern: "api.atlas.example/v1/*", script: "api" };
  assert.deepEqual(w.state.routes[1], expected);
  const move = await w.plan("worker.route", route, { worker: "web" });
  assert.deepEqual(
    move.plan.impact.affects.map(({ alias }) => alias),
    ["api", "web"],
  );
  assert.equal((await w.run(move)).status, "succeeded");
  assert.equal(w.state.routes[1]["script"], "web");
  assert.equal((await w.run(await w.recover(move.ref))).status, "succeeded");
  assert.deepEqual(w.state.routes[1], expected);
});

void test("a route that could not work or could not be restored is refused", async () => {
  const spec = { worker: "api" };
  const present =
    (script?: string, id = 21) =>
    (w: W) =>
      w.state.routes.push({ id: hex(id), pattern: "api.atlas.example/v1/*", script });
  await refuses("worker.route", [
    ["never deployed", "conflict", /deployed/, (w) => (w.state.deployed = false), route, spec],
    ["no record", "conflict", /proxied/, (w) => (w.state.records = []), route, spec],
    [
      "record without proxy",
      "conflict",
      /proxied/,
      (w) => (w.state.records = [record(1, "api.atlas.example", "A", "x", false)]),
      ...([route, spec] as const),
    ],
    ["foreign Worker", "conflict", /alias/, present("theirs"), route, spec],
    ["route without a Worker", "conflict", /alias/, present(), route, spec],
    ["another ID", "policy_denied", /granted one/, present("web", 22), route, spec],
    ["unknown Worker", "policy_denied", /./, nothing, route, { worker: "other" }],
    ["pattern in the request", "invalid_request", /./, nothing, route, { ...spec, pattern: "*/*" }],
  ]);
});

void test("a route or domain can be tied to the version that has all traffic", async () => {
  const to = { worker: "api", version: "api-v2" };
  for (const [kind, target] of [
    ["worker.route", route],
    ["worker.domain", domain],
  ] as const) {
    const w = world();
    const stored = await w.plan(kind, target, to);
    assert.match(stored.plan.impact.notes.join(), /only while api-v2 has all traffic/);
    assert.deepEqual(stored.plan.steps[0]?.expected, { worker: "api" });
    assert.equal((await w.run(stored)).status, "succeeded", kind);
    const open = await world().plan(kind, target, { worker: "api" });
    assert.match(open.plan.impact.notes.join(), /whichever version of api/);
    assert.notEqual(open.plan.digest, stored.plan.digest);

    await refuses(kind, [
      [
        "another version",
        "conflict",
        /named version/,
        nothing,
        target,
        { ...to, version: "api-v1" },
      ],
      [
        ...(["split traffic", "conflict", /named version/] as const),
        (v) => (v.state.served = [...share(hex(60), 90), ...share(hex(61), 10)]),
        ...([target, to] as const),
      ],
      ["unknown version", "policy_denied", /version/, nothing, target, { ...to, version: "none" }],
    ]);
    // It leads there already. That is only an answer if the named version has the traffic.
    await assert.rejects(w.plan(kind, target, to), code("invalid_request", /already/));
    w.state.served = share(hex(61));
    await assert.rejects(w.plan(kind, target, to), code("conflict", /named version/));
    await assert.rejects(
      w.plan(kind, target, { worker: "api" }),
      code("invalid_request", /already/),
    );
    // Without a part of the traffic, another version does not matter.
    const v = world();
    v.state.served = [...share(hex(61), 0), ...share(hex(60))];
    const next = await v.plan(kind, target, to);
    // Somebody deploys after the plan.
    v.state.served = share(hex(61));
    let asked = 0;
    v.approvals.onAsk = () => (asked += 1);
    await assert.rejects(v.run(next), code("conflict", /named version/));
    assert.deepEqual([v.cloud.changes, asked], [[], 0]);
  }
});

void test("a domain is attached, moved and moved back", async () => {
  const w = world();
  const stored = await w.plan("worker.domain", domain, { worker: "api" });
  assert.equal((await w.run(stored)).status, "succeeded");
  const attached = { hostname: "app.atlas.example", service: "api", zone_id: ZONE_ID, id: hex(25) };
  assert.deepEqual(w.state.domains, [attached]);
  const move = await w.plan("worker.domain", domain, { worker: "web" });
  assert.equal((await w.run(move)).status, "succeeded");
  assert.equal((await w.run(await w.recover(move.ref))).status, "succeeded");
  assert.deepEqual(w.state.domains, [attached]);

  const spec = { worker: "api" };
  await refuses("worker.domain", [
    ["never deployed", "conflict", /deployed/, (v) => (v.state.deployed = false), domain, spec],
    [
      "name in use",
      "conflict",
      /DNS records/,
      (v) => v.state.records.push(record(6, "app.atlas.example", "A", "x")),
      ...([domain, spec] as const),
    ],
    [
      "foreign Worker",
      "conflict",
      /alias/,
      (v) => v.state.domains.push({ hostname: "app.atlas.example", service: "theirs" }),
      ...([domain, spec] as const),
    ],
  ]);
});

void test("a zone setting gets stricter, never weaker, except by a recovery", async () => {
  const w = world();
  const stored = await w.plan("zone.setting", ssl, { value: "strict" });
  assert.match(stored.plan.impact.notes.join(), /certificate/);
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.equal(w.state.setting["value"], "strict");
  await assert.rejects(w.plan("zone.setting", ssl, { value: "full" }), code("policy_denied"));
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.equal(w.state.setting["value"], "full");
  const set = (setting: Item) => (v: W) => Object.assign(v.state.setting, setting);
  await refuses("zone.setting", [
    ["value of another setting", "invalid_request", /value/, nothing, ssl, { value: "on" }],
    [
      "unknown present value",
      "conflict",
      /restored/,
      set({ value: "origin_pull" }),
      ssl,
      { value: "strict" },
    ],
    [
      "another setting",
      "conflict",
      /planned/,
      set({ id: "development_mode" }),
      ssl,
      { value: "on" },
    ],
    ["same value", "invalid_request", /already/, nothing, ssl, { value: "full" }],
  ]);
});

void test("a reviewed firewall rule is added once", async () => {
  const w = world();
  const stored = await w.plan("waf.rule", firewall, { rule: "no-x" });
  assert.match(stored.plan.impact.notes[0] ?? "", /after 1 other rules/);
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.state.ruleset.rules[1], { ref: "ga-no-x", ...RULE, enabled: true });
  await assert.rejects(w.plan("waf.rule", firewall, { rule: "no-x" }), code("invalid_request"));
  const more = await w.plan("waf.rule", firewall, { rule: "watch" });
  assert.equal(more.plan.impact.notes.length, 1);

  const own = (more: Item) => (v: W) =>
    v.state.ruleset.rules.push({ ref: "ga-no-x", ...RULE, enabled: true, ...more });
  const set = (change: Item) => (v: W) => Object.assign(v.state.ruleset, change);
  const spec = { rule: "no-x" };
  await refuses("waf.rule", [
    [
      "changed",
      "conflict",
      /changed or turned off/,
      own({ expression: "(a eq a)" }),
      firewall,
      spec,
    ],
    ["other action", "conflict", /changed or turned off/, own({ action: "log" }), firewall, spec],
    ["turned off", "conflict", /changed or turned off/, own({ enabled: false }), firewall, spec],
    ["twice", "conflict", /twice/, (v) => (own({})(v), own({})(v)), firewall, spec],
    ["not reviewed", "policy_denied", /alias/, nothing, firewall, { rule: "other" }],
    ["managed list", "conflict", /firewall rules/, set({ kind: "managed" }), firewall, spec],
    ["other phase", "conflict", /firewall rules/, set({ phase: "http_ratelimit" }), firewall, spec],
    [
      "expression in the request",
      "invalid_request",
      /./,
      nothing,
      firewall,
      { ...spec, expression: "true" },
    ],
  ]);
});

void test("somebody else's change to the same rules is noticed", async () => {
  const before = world();
  const stale = await before.plan("waf.rule", firewall, { rule: "no-x" });
  before.state.ruleset["version"] = "8";
  await assert.rejects(before.run(stale), code("stale_state"));
  assert.deepEqual(before.cloud.changes, []);

  // At the same moment as the request itself.
  for (const change of [
    (w: W) => w.state.ruleset.rules.push({ ref: "new" }),
    (w: W) => (w.state.ruleset["version"] = "8"),
  ]) {
    const during = world();
    const stored = await during.plan("waf.rule", firewall, { rule: "no-x" });
    during.cloud.faults.push({ on: "POST", kind: "run", run: () => void change(during) });
    assert.notEqual((await during.run(stored)).status, "succeeded");
    assert.equal(during.cloud.changes.length, 1);
  }
});

const OPEN = { include: ["guest", "team"], exclude: [], require: [] };

void test("an access policy lets fewer people in, and the plan names nobody", async () => {
  const w = world();
  const former = structuredClone(w.state.access);
  const spec = { include: ["team"], exclude: ["guest"], require: ["office", "admins"] };
  const stored = await w.plan("access.policy", access, spec);
  assert.ok(!JSON.stringify(stored.plan).includes("canary"));
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.state.access, {
    ...{ id: hex(40), name: "canary-policy-name", decision: "allow", precedence: 1 },
    include: [{ email_domain: { domain: "atlas.example" } }],
    exclude: [{ email: { email: "canary-guest@atlas.example" } }],
    require: [
      { group: { id: "11111111-2222-4333-8444-555555555555" } },
      { ip: { ip: "93.184.216.0/24" } },
    ],
  });
  await assert.rejects(w.plan("access.policy", access, spec), code("invalid_request", /already/));
  for (const [name, wider] of [
    ["include", { ...spec, include: ["team", "guest"] }],
    ["exclude", { ...spec, exclude: [] }],
    ["require", { ...spec, require: ["office"] }],
  ] as const) {
    await assert.rejects(w.plan("access.policy", access, wider), code("policy_denied"), name);
  }
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(
    new Set(w.state.access["include"] as Item[]),
    new Set(former["include"] as Item[]),
  );
});

void test("an access policy that could not be restored is left alone", async () => {
  const set = (change: Item) => (w: W) => Object.assign(w.state.access, change);
  const spec = { ...OPEN, include: ["team"] };
  const cases = [
    ["everyone", { include: [{ everyone: {} }] }],
    ["unknown person", { include: [{ email: { email: "x@atlas.example" } }] }],
    ["two in one", { include: [{ email_domain: { domain: "atlas.example" }, ip: { ip: "b" } }] }],
    ["bypass", { decision: "bypass" }],
    ["approval", { approval_required: true }],
    ["session length", { session_duration: "1h" }],
    ["shared policy", { reusable: true }],
    ["no order", { precedence: null }],
  ] as const;
  await refuses("access.policy", [
    ...cases.map(([name, change]): Case => [
      name,
      "conflict",
      /restored/,
      set(change),
      access,
      spec,
    ]),
    ["nobody left", "invalid_request", /./, nothing, access, { ...OPEN, include: [] }],
    ["not in the policy", "policy_denied", /alias/, nothing, access, { ...OPEN, exclude: ["all"] }],
    [
      "address in the request",
      "invalid_request",
      /./,
      nothing,
      access,
      { ...OPEN, include: ["a@b.c"] },
    ],
    ["same", "invalid_request", /already/, nothing, access, OPEN],
  ]);
});

void test("session identifiers are added and never dropped", async () => {
  const w = world();
  const header = { type: "header", name: "authorization" };
  const cookie = { type: "cookie", name: "session" };
  const stored = await w.plan("api.configuration", shield, { identifiers: [header, cookie] });
  assert.equal((await w.run(stored)).status, "succeeded");
  assert.deepEqual(w.state.identifiers, [cookie, header]);
  await assert.rejects(
    w.plan("api.configuration", shield, { identifiers: [cookie] }),
    code("policy_denied"),
  );
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
  assert.deepEqual(w.state.identifiers, [header]);
  await refuses("api.configuration", [
    ["same", "invalid_request", /already/, nothing, shield, { identifiers: [header] }],
    [
      "claims of a token",
      "conflict",
      /restored/,
      (v) => v.state.identifiers.push({ type: "jwt", name: "$.sub" }),
      ...([shield, { identifiers: [header] }] as const),
    ],
  ]);
});

void test("another zone is refused before any request", async () => {
  const w = world();
  const other = { ...api, scopeAlias: "elsewhere" };
  await assert.rejects(
    w.plan("dns.record", other, { pointsTo: "spare", ttl: 1, proxied: true }),
    code("policy_denied"),
  );
  assert.deepEqual(w.cloud.requests, []);
});

void test("a name that nobody registered or granted is refused before any request", async () => {
  const record = { pointsTo: "spare", ttl: 1, proxied: true };
  const cases: [string, ErrorCode, RegExp, ResourceRef, Item][] = [
    ["dns.record", "policy_denied", /not in the network/, { ...api, alias: "none" }, record],
    ["dns.record", "policy_denied", /alias/, api, { ...record, pointsTo: "none" }],
    ["dns.record", "invalid_request", /type A/, api, { ...record, pointsTo: "pages" }],
    ["dns.record", "invalid_request", /TTL/, api, { ...record, ttl: 300 }],
    ["worker.route", "policy_denied", /not in/, { ...route, alias: "none" }, { worker: "api" }],
    ["worker.route", "policy_denied", /Worker/, route, { worker: "none" }],
    ["worker.domain", "policy_denied", /not in/, { ...domain, alias: "none" }, { worker: "api" }],
    ["worker.domain", "policy_denied", /Worker/, domain, { worker: "none" }],
    ["waf.rule", "policy_denied", /alias/, firewall, { rule: "none" }],
    ...["include", "exclude", "require"].map(
      (list): [string, ErrorCode, RegExp, ResourceRef, Item] => [
        ...(["access.policy", "policy_denied", /alias/, access] as const),
        { ...OPEN, [list]: ["none"] },
      ],
    ),
  ];
  for (const [kind, expected, reason, target, spec] of cases) {
    const w = world();
    const what = `${kind} ${JSON.stringify(spec)}`;
    await assert.rejects(w.ask(kind, target, spec as never), code(expected, reason), what);
    assert.deepEqual(w.cloud.requests, [], what);
  }
  // Nor is the state shown of something that is not in the policy.
  const w = world();
  for (const [kind, target] of [
    ["dns.record", api],
    ["worker.route", route],
    ["worker.domain", domain],
  ] as const) {
    const one = { ...target, alias: "none" };
    const looked = w.clock.drive(w.planner.baseline(w.context(), kind, one));
    await assert.rejects(looked, code("policy_denied"));
  }
  assert.deepEqual(w.cloud.requests, []);
});

void test("a network policy with a mistake in it is not accepted", () => {
  const [first, ...others] = POLICY.records;
  const target = (type: "A" | "AAAA" | "CNAME" | "TXT", value: string) => ({
    targets: [{ alias: "t", type, value }],
  });
  const audience = (type: string, value: string) => ({ audiences: [{ alias: "t", type, value }] });
  const rule = (expression: string) => ({ wafRules: [{ alias: "t", ...RULE, expression }] });
  const two = (type: "A" | "CNAME" | "TXT", ...values: string[]) => ({
    targets: values.map((value, i) => ({ alias: `t${i}`, type, value })),
  });
  const bad: object[] = [
    ...[{ salt: "" }, { salt: "x".repeat(31) }, { salt: undefined }],
    ...[two("A", "93.184.216.34", "93.184.216.34"), two("TXT", "a", '"a"')],
    two("CNAME", "a.example", "a.example"),
    {
      audiences: [
        ...POLICY.audiences,
        { alias: "u", type: "email_domain", value: "Atlas.Example" },
      ],
    },
    ...["*", "*.api", "-a", "a..b", "a b", "a.", ""].map((label) => ({
      records: [{ ...first, label }, ...others],
    })),
    { records: [first, first] },
    { records: [first, { ...first, ref: ref("dns_record", "again") }] },
    { records: [{ ...first, ref: route }] },
    { records: [{ ref: www, label: "_acme-challenge", type: "CNAME" }] },
    ...[
      ...["10.0.0.1", "127.0.0.1", "0.0.0.0", "169.254.169.254", "172.20.0.1", "192.168.1.1"],
      ...["100.64.0.1", "198.18.0.1", "224.0.0.1", "1.2.3", "1.2.3.4/8", "example.com"],
    ].map((value) => target("A", value)),
    ...["::1", "fe80::1", "fc00::1", "2001:db8::1", "::ffff:10.0.0.1", "1.2.3.4"].map((value) =>
      target("AAAA", value),
    ),
    ...["localhost", "https://a.example", "a.example/", "1.2.3.4", "*.a.example"].map((value) =>
      target("CNAME", value),
    ),
    target("TXT", "a\nb"),
    { routes: [{ ...POLICY.routes[0], path: "*" }] },
    { routes: [{ ...POLICY.routes[0], label: "*" }] },
    { routes: [{ ...POLICY.routes[0], ref: api }] },
    { domains: [{ ...POLICY.domains[0], label: "*" }] },
    { domains: [{ ...POLICY.domains[0], ref: api }] },
    ...[audience("everyone", "x"), audience("email", ""), audience("ip", "0.0.0.0/0")],
    ...[rule("true"), rule(""), rule("(true)")],
    { targets: [...POLICY.targets, ...POLICY.targets] },
    { audiences: [...POLICY.audiences, ...POLICY.audiences] },
    { wafRules: [...POLICY.wafRules, ...POLICY.wafRules] },
  ];
  for (const change of bad) {
    assert.throws(
      () => networkKinds({ ...POLICY, ...change }),
      /network policy|invalid/,
      JSON.stringify(change),
    );
  }
  const address = target("AAAA", "2606:2800:21f:cb07::1");
  assert.equal(networkKinds({ ...POLICY, ...address }).length, 7);
  const again = target("AAAA", "2606:2800:021F:CB07:0:0:0:1").targets.map((one) => ({
    ...one,
    alias: "again",
  }));
  assert.throws(
    () => networkKinds({ ...POLICY, targets: [...address.targets, ...again] }),
    /value of a target is listed twice/,
  );
});

void test("no field of a change looks like the alias of a resource", () => {
  // The tools of #69 check every input field of that name against the grant.
  const names = (value: unknown): string[] =>
    typeof value !== "object" || value === null
      ? []
      : Object.entries(value).flatMap(([key, one]) => [key, ...names(one)]);
  for (const { kind, spec } of networkKinds(POLICY)) {
    assert.deepEqual(
      names(spec).filter((name) => /alias$/i.test(name)),
      [],
      kind,
    );
  }
});

void test("requests of network changes match the pinned baseline", async (t) => {
  const run = (kind: string, target: ResourceRef, spec: Item, isUndone: boolean) => async () => {
    const w = world();
    return tally(w, await w.plan(kind, target, spec as never), isUndone);
  };
  await matchBaseline(t, new URL("baseline.json", import.meta.url), {
    record: run("dns.record", api, { pointsTo: "spare", ttl: 1, proxied: true }, true),
    route: run("worker.route", route, { worker: "api" }, false),
    domain: run("worker.domain", domain, { worker: "api" }, false),
    setting: run("zone.setting", ssl, { value: "strict" }, true),
    rule: run("waf.rule", firewall, { rule: "no-x" }, false),
    access: run("access.policy", access, { ...OPEN, include: ["team"] }, true),
    identifiers: run(
      "api.configuration",
      shield,
      {
        identifiers: [
          { type: "header", name: "authorization" },
          { type: "cookie", name: "session" },
        ],
      },
      true,
    ),
  });
});
