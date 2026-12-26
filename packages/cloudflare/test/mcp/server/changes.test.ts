import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, type Sha256 } from "@generatedart/contracts";
import {
  type ChangeKind,
  type JsonObject,
  PlanJournal,
  stateDigest,
} from "../../../src/change/planner/index.ts";
import { networkKinds } from "../../../src/change/network/index.ts";
import { storageKinds } from "../../../src/change/storage/index.ts";
import { workerKinds } from "../../../src/change/workers/index.ts";
import {
  type AliasDirectory,
  type Context,
  type Outcome,
  type ResourceRef,
  succeed,
} from "../../../src/core/contracts/index.ts";
import { fixtureProvenance, fixtureRef } from "../../../src/core/fixtures/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import {
  type AdmittedCall,
  CATALOGUE,
  manifestView,
  Registry,
  schemaProblems,
} from "../../../src/mcp/registry/index.ts";
import {
  artifactRefFor,
  CHANGE_TOOL_IDS,
  changeAdapters,
  CONFIGURABLE,
  Connector,
  HOST_TOOLS,
  planRefFor,
  withChanges,
} from "../../../src/mcp/server/index.ts";
import { answer, grant, id, ref } from "../../identity/grants/world.ts";
import { uuid, world as workerWorld } from "../../change/workers/provider.ts";
import { queue, setUp } from "./hosted.ts";

// Plans through the whole connector. Only the provider is made up.

type Values = Record<"path" | "value", string>;
interface Plan {
  planRef: string;
  planDigest: string;
  state: string;
  risk: string;
  affects: string[];
  steps: {
    step: string;
    change: string;
    effect: string;
    recovery: string | null;
    differences: { path: string; before: string; after: string }[];
  }[];
  notes: string[];
}
const dataOf = (outcome: Outcome<unknown>): unknown => {
  assert.equal(outcome.status, "ok", JSON.stringify(outcome));
  return outcome.data;
};
const planIn = (outcome: Outcome<unknown>) => dataOf(outcome) as Plan;
const refOf = (outcome: Outcome<unknown>) =>
  (dataOf(outcome) as { baselineRef: string }).baselineRef;

const at = { resourceAlias: "jobs-queue", scopeAlias: "shared" };
const wanted = { deliveryDelay: 5, paused: false, retentionSeconds: 60 };
const READ_QUEUES = ["queues.get"];

async function queues(over: Parameters<typeof grant>[0] = {}, isOn = true) {
  const journal = new PlanJournal(":memory:");
  const changes = { kinds: storageKinds([]), journal };
  const host = await setUp(
    {
      allowedToolIds: CHANGE_TOOL_IDS,
      allowedOperationIds: ["change.plan", ...READ_QUEUES],
      resourceAliases: ["jobs-queue"],
      ...over,
    },
    [queue("jobs-queue", "alpha-jobs")],
    { permissions: ["Queues Read"], ...(isOn ? { changes } : {}) },
  );
  const { http } = host;
  const settings = { delivery_delay: 0, delivery_paused: false, message_retention_period: 60 };
  const before = http.respond;
  http.respond = (request) => {
    if (!request.url.endsWith(`/queues/${id("queue jobs-queue")}`))
      return before(request, new AbortController().signal);
    const result = { queue_id: id("queue jobs-queue"), queue_name: "alpha-jobs", settings };
    return Promise.resolve(answer({ success: true, errors: [], result }));
  };
  const baseline = async (context: Partial<Context> = {}) =>
    host.invoke("get_change_baseline", { ...at, changeKind: "queue.configure" }, context);
  const configure = (baselineRef: string, to: object = wanted, kind = "queue.configure") =>
    host.invoke("configure_resource", { ...at, baselineRef, change: { kind, to } });
  return { ...host, journal, settings, baseline, configure };
}

test("a change is planned from its baseline, and nothing is changed", async () => {
  const { http, baseline, configure, invoke, journal, logged } = await queues();
  const start = dataOf(await baseline()) as {
    baselineRef: string;
    exists: boolean;
    fields: object[];
  };
  assert.equal(start.exists, true);
  assert.deepEqual(start.fields, [
    { path: "/deliveryDelay", value: "0" },
    { path: "/paused", value: "false" },
    { path: "/retentionSeconds", value: "60" },
  ]);
  const outcome = await configure(start.baselineRef);
  const plan = planIn(outcome);
  assert.deepEqual([plan.state, plan.steps.length], ["validated", 1]);
  assert.deepEqual(plan.steps[0]?.differences, [
    { path: "/deliveryDelay", before: "0", after: "5" },
  ]);
  assert.deepEqual(
    [plan.steps[0].effect, typeof plan.steps[0].recovery],
    ["compensable", "string"],
  );
  assert.ok(outcome.provenance.requests > 0);
  // It is the planner's plan, whatever a tool calls it.
  const stored = journal.load("alpha", `pln_${plan.planDigest.slice(7, 39)}`);
  assert.equal(stored?.plan.requestedBy, "model-a");
  assert.equal(planRefFor(stored.ref), plan.planRef);
  assert.deepEqual(dataOf(await invoke("get_change_plan", { planRef: plan.planRef })), plan);
  assert.ok(http.requests.every(({ method }) => method === "GET"));
  assert.deepEqual(logged, []);
});

test("a plan needs a present baseline and the right words", async () => {
  const { http, settings, baseline, configure } = await queues();
  const old = refOf(await baseline());
  settings.delivery_delay = 9;
  assert.equal((await configure(old)).error?.code, "stale_state");
  const now = refOf(await baseline());
  assert.notEqual(now, old);
  // Nothing exists at this reference, but the queue does.
  assert.equal((await configure("state_does-not-exist")).error?.code, "stale_state");
  assert.equal((await configure("plan_AAAAAAAAAAAAAAAAAAAAAA")).error?.code, "invalid_request");
  assert.equal((await configure(`${now.slice(0, -1)}_`)).error?.code, "invalid_request");
  const sent = http.requests.length;
  for (const [kind, to] of [
    ["queue.configure", { ...wanted, more: 1 }],
    ["queue.configure", { ...wanted, deliveryDelay: -1 }],
    ["queue.consumer", wanted],
    ["queue.delete", {}],
    ["worker.deploy", { releaseRef: `sha256:${"0".repeat(64)}`, trafficPercent: 100 }],
  ] as const)
    assert.equal((await configure(now, to, kind)).error?.code, "invalid_request", kind);
  assert.equal(http.requests.length, sent);
  // The schema has it and this host does not.
  const [kind, to] = ["zone.setting", { value: "on" }] as const;
  assert.equal((await configure(now, to, kind)).error?.code, "invalid_request");
});

test("a grant for reading does not plan, and nobody sees the plan of another project", async () => {
  const reader = await queues({ allowedOperationIds: READ_QUEUES });
  assert.equal((await reader.baseline()).error?.code, "policy_denied");
  assert.equal(reader.http.requests.length, 0);

  const host = await queues();
  const plan = planIn(await host.configure(refOf(await host.baseline())));
  const foreign = { ...at, resourceAlias: "other-queue", changeKind: "queue.configure" };
  assert.equal((await host.invoke("get_change_baseline", foreign)).error?.code, "policy_denied");
  const other = planRefFor(`pln_${"0".repeat(32)}`);
  assert.equal((await host.invoke("get_change_plan", { planRef: other })).error?.code, "not_found");
  const stranger = { projectKey: "beta", principalId: "model-b" };
  const got = await host.invoke("get_change_plan", { planRef: plan.planRef }, stranger);
  assert.equal(got.data, null);

  // A grant that no longer covers the queue no longer shows its plan.
  host.world.load(
    grant({
      revision: 2,
      ...{ allowedToolIds: CHANGE_TOOL_IDS, resourceAliases: ["api-dev"] },
      allowedOperationIds: ["change.plan", ...READ_QUEUES],
    }),
  );
  const later = await host.invoke("get_change_plan", { planRef: plan.planRef });
  assert.equal(later.error?.code, "policy_denied");
});

const route = ref({ kind: "worker_route", alias: "api-route", scopeAlias: "main-zone" });
const network = networkKinds({
  ...{ salt: "s".repeat(32), records: [], targets: [], domains: [], audiences: [], wafRules: [] },
  routes: [{ ref: route, label: "api", path: "/*", account: "shared" }],
});
const ROUTE_READS = [
  ...["zones.get", "workers.routes.list", "workers.deployments.list", "dns.records.list"],
];

/** One queue and one route that lead to Workers and queues, and people who may see less. */
async function shared() {
  const journal = new PlanJournal(":memory:");
  const reads = [
    ...["change.plan", ...ROUTE_READS, "queues.get", "queues.list", "queues.consumers.list"],
    "workers.scripts.list",
  ];
  const all = ["api-dev", "jobs-dev", "api-route", "jobs-queue", "dead-queue"];
  const rights = { allowedToolIds: CHANGE_TOOL_IDS, allowedOperationIds: reads };
  const host = await setUp(
    { ...rights, resourceAliases: all },
    [
      ...[queue("jobs-queue", "alpha-jobs"), queue("dead-queue", "alpha-dead")],
      { ...route, name: null, path: [{ name: "route_id", id: id("route api") }] },
    ],
    {
      permissions: [
        "DNS Read",
        "Queues Read",
        "Zone Read",
        "Workers Routes Read",
        "Workers Scripts Read",
      ],
      changes: { kinds: [...storageKinds([]), ...network], journal },
    },
  );
  const less: Record<"ops-a" | "narrow" | "blind" | "half" | "newer", object> = {
    // The same as the maker, then one who lacks some of the things, all reads, or the dead queue.
    ...{ "ops-a": { revision: 2 }, narrow: { resourceAliases: ["api-route", "jobs-queue"] } },
    blind: { allowedOperationIds: ["change.plan"] },
    newer: { resourceAliases: all.filter((one) => one !== "api-dev") },
    half: { resourceAliases: all.filter((one) => one !== "dead-queue") },
  };
  for (const [principalId, over] of Object.entries(less)) {
    const role = principalId === "ops-a" ? "operator" : "session";
    host.world.load(grant({ ...rights, resourceAliases: all, principalId, role, ...over }));
  }
  const { http } = host;
  const before = http.respond;
  const pattern = "api.example.test/*";
  const queues = [
    { queue_id: id("queue jobs-queue"), queue_name: "alpha-jobs" },
    { queue_id: id("queue dead-queue"), queue_name: "alpha-dead" },
  ];
  const results: [RegExp, unknown][] = [
    [/\/workers\/routes$/, [{ id: id("route api"), pattern, script: "alpha-api-development" }]],
    [/\/queues\/\w+\/consumers$/, []],
    [/\/queues$/, queues],
    [/\/dns_records$/, [{ id: id("r"), type: "A", name: "api.example.test", proxied: true }]],
    [/\/deployments$/, { deployments: [{ created_on: "2026-01-01T00:00:00Z", versions: [] }] }],
  ];
  http.respond = (request, signal) => {
    const { pathname } = new URL(request.url);
    const found = results.find(([path]) => path.test(pathname));
    if (!found) return before(request, signal);
    const result = found[1];
    const count = Array.isArray(result) ? result.length : 1;
    const result_info = { page: 1, per_page: 100, count, total_count: count, total_pages: 1 };
    return Promise.resolve(answer({ success: true, errors: [], result, result_info }));
  };
  const plan = async (kind: string, where: object, to: object) => {
    const read = await host.invoke("get_change_baseline", { ...where, changeKind: kind });
    const input = { ...where, baselineRef: refOf(read), change: { kind, to } };
    return planIn(await host.invoke("configure_resource", input));
  };
  const seenBy = (principalId: string, { planRef }: Plan) =>
    host.invoke("get_change_plan", { planRef }, { principalId });
  return { ...host, plan, seenBy, results, journal, rights: { ...rights, resourceAliases: all } };
}

test("a plan shows each reader only what their own grant leads to", async () => {
  const w = await shared();
  const where = { resourceAlias: "api-route", scopeAlias: "main-zone" };
  const plan = await w.plan("worker.route", where, { worker: "jobs-dev" });
  assert.deepEqual(plan.steps[0]?.differences, [
    { path: "/worker", before: "api-dev", after: "jobs-dev" },
  ]);
  assert.deepEqual(plan.affects, ["api-dev", "jobs-dev"]);
  // Somebody who has to decide sees all of it, if they may.
  assert.deepEqual(planIn(await w.seenBy("ops-a", plan)), plan);

  for (const who of ["narrow", "blind"] as const) {
    const got = await w.seenBy(who, plan);
    assert.equal(got.status, "partial", who);
    const { steps, affects, planDigest } = got.data as Plan;
    assert.equal(planDigest, plan.planDigest);
    const [step] = steps;
    assert.deepEqual(
      [step?.change, step?.recovery, step?.differences],
      ["(not granted)", "(not granted)", []],
    );
    // What it affects says what it does.
    assert.deepEqual(affects, []);
    const missing = ["plan/affects", "plan/differences", "plan/notes", "plan/summaries"];
    assert.deepEqual(got.provenance.coverage.missing, missing);
    assert.doesNotMatch(JSON.stringify(got), /api-dev|jobs-dev/);
  }

  // A provider that does not answer is not a missing grant.
  const { respond } = w.http;
  w.http.respond = () => Promise.resolve(answer({ success: false, errors: [], result: null }, 404));
  const [unread] = ((await w.seenBy("ops-a", plan)).data as Plan).steps;
  assert.deepEqual(
    [unread?.change, unread?.recovery, unread?.differences],
    ["(could not be read)", "(could not be read)", []],
  );
  // A grant that is replaced while the provider is asked counts at once.
  w.http.respond = (request, signal) => {
    w.http.respond = respond;
    w.world.load(
      grant({
        ...{ principalId: "ops-a", role: "operator", revision: 3, resourceAliases: ["api-route"] },
        ...{ allowedToolIds: CHANGE_TOOL_IDS, allowedOperationIds: ["change.plan"] },
      }),
    );
    return respond(request, signal);
  };
  const replaced = await w.seenBy("ops-a", plan);
  assert.deepEqual([replaced.data, replaced.error?.code], [null, "policy_denied"]);
  w.world.load(grant({ ...w.rights, principalId: "ops-a", role: "operator", revision: 4 }));

  // The old Worker is named by the way back alone.
  const newer = await w.seenBy("newer", plan);
  assert.equal(newer.status, "partial");
  assert.doesNotMatch(JSON.stringify(newer), /api-dev/);

  // The target has moved on since. What the way back names is still the state before.
  w.results[0]![1] = [];
  const later = await w.seenBy("ops-a", plan);
  assert.deepEqual((later.data as Plan).steps, plan.steps);
  // A lost right counts for the maker too.
  const fewer = { resourceAliases: ["api-route"], allowedToolIds: CHANGE_TOOL_IDS, revision: 2 };
  w.world.load(grant({ ...fewer, allowedOperationIds: ["change.plan", ...ROUTE_READS] }));
  const own = await w.seenBy("model-a", plan);
  assert.equal(own.status, "partial", JSON.stringify(own));
  assert.doesNotMatch(JSON.stringify(own), /api-dev|jobs-dev/);
});

test("whoever undoes the plan of somebody else learns no more from it", async () => {
  const w = await shared();
  const where = { resourceAlias: "api-route", scopeAlias: "main-zone" };
  const { planRef, planDigest } = await w.plan("worker.route", where, { worker: "jobs-dev" });
  // As if an executor had carried it out.
  const stored = w.journal.load("alpha", `pln_${planDigest.slice(7, 39)}`)!;
  const now = w.world.clock.now();
  const lease = w.journal.acquire(stored, [], now, now + 1000);
  const step = "point";
  const [before, after] = ["api-dev", "jobs-dev"].map((worker) => stateDigest({ worker })!);
  w.journal.append(lease, now, { kind: "intent", step, before: before! });
  w.journal.append(lease, now, { kind: "verified", step, after: after!, problem: null });
  w.journal.finish(lease, now, "succeeded", null);
  const [routes] = w.results;
  routes![1] = [
    { id: id("route api"), pattern: "api.example.test/*", script: "alpha-jobs-development" },
  ];
  const undo = (principalId: string) => w.invoke("plan_recovery", { planRef }, { principalId });
  const all = planIn(await undo("ops-a"));
  assert.ok(all.notes.some((note) => note.includes("api-dev")));
  const [whole] = all.steps;
  assert.deepEqual(whole?.differences, [{ path: "/worker", before: "jobs-dev", after: "api-dev" }]);
  // Its notes name the state it started from. Once that is another one, nothing confirms them.
  const present = routes![1];
  routes![1] = [];
  const later = (await w.seenBy("ops-a", all)).data as Plan;
  assert.deepEqual([later.notes, later.steps[0]?.differences[0]?.before], [[], "(not confirmed)"]);
  routes![1] = present;
  // This one sees the present Worker and not the former one.
  const part = await undo("newer");
  assert.equal(part.status, "partial", JSON.stringify(part));
  assert.doesNotMatch(JSON.stringify(part), /api-dev/);
});

test("a queue that is only named as an output counts too", async () => {
  const w = await shared();
  const to = {
    ...{ worker: "api-dev", batchSize: 5, maxWaitMs: 1000, maxRetries: 3, retryDelay: 0 },
    ...{ maxConcurrency: null, deadLetter: "dead-queue" },
  };
  const plan = await w.plan("queue.consumer", at, to);
  assert.match(JSON.stringify(plan), /dead-queue/);
  assert.deepEqual(planIn(await w.seenBy("ops-a", plan)), plan);
  const got = await w.seenBy("half", plan);
  assert.equal(got.status, "partial");
  assert.doesNotMatch(JSON.stringify(got), /dead-queue/);
  // Nothing undoes this step, so the state before is shown only while it is the present one.
  const others = [{ consumer_id: "c", type: "worker", script_name: "alpha-api-development" }];
  w.results[1]![1] = others;
  const [step] = ((await w.seenBy("ops-a", plan)).data as Plan).steps;
  assert.ok(step!.differences.length > 0);
  assert.ok(step!.differences.every(({ before }) => before === "(not confirmed)"));
});

/** Something for each kind to change, with a policy that knows it. */
const recordRef = ref({ kind: "dns_record", alias: "www", scopeAlias: "main-zone" });
const domain = ref({ kind: "worker_domain", alias: "api-domain" });
const everyNetworkKind = networkKinds({
  salt: "s".repeat(32),
  records: [{ ref: recordRef, label: "api", type: "A" }],
  targets: [
    { alias: "old-origin", type: "A", value: "203.0.113.1" },
    { alias: "new-origin", type: "A", value: "203.0.113.2" },
  ],
  routes: [{ ref: route, label: "api", path: "/*", account: "shared" }],
  domains: [{ ref: domain, label: "api", zone: "main-zone" }],
  audiences: [{ alias: "staff", type: "email_domain", value: "example.test" }],
  wafRules: [
    {
      alias: "bots",
      action: "log",
      expression: '(http.request.uri.path contains "/x")',
      description: "bots",
    },
  ],
});

test("each change gets past the real policy, and a record is planned by it", async () => {
  const zone = { scopeAlias: "main-zone" };
  const consumer = { batchSize: 5, maxWaitMs: 1000, maxRetries: 3, retryDelay: 0 };
  const wanting: Record<string, [target: string, to: object, scope?: object]> = {
    "worker.configure": ["api-dev", { observability: true, samplingRate: 1, logpush: false }],
    "worker.route": ["api-route", { worker: "api-dev" }, zone],
    "worker.domain": ["api-domain", { worker: "api-dev" }],
    "dns.record": ["www", { pointsTo: "new-origin", ttl: 300, proxied: false }, zone],
    "zone.setting": ["min-tls", { value: "1.2" }, zone],
    "waf.rule": ["firewall", { rule: "bots" }, zone],
    "access.policy": ["staff-only", { include: ["staff"], exclude: [], require: [] }],
    "api.configuration": ["shield", { identifiers: [{ type: "header", name: "x-id" }] }, zone],
    "queue.configure": ["jobs-queue", wanted],
    "queue.consumer": [
      "jobs-queue",
      { ...consumer, worker: "api-dev", maxConcurrency: null, deadLetter: null },
    ],
    "r2.public_access": ["media", { enabled: false }],
    "r2.lifecycle": ["media", { rules: [] }],
    "d1.configure": ["main-db", { readReplication: true }],
  };
  assert.deepEqual(Object.keys(wanting).sort(), CONFIGURABLE.toSorted());
  const thing = (
    kind: ResourceRef["kind"],
    alias: string,
    path: [name: string, id: string][],
    scopeAlias = "shared",
  ) => ({
    ...({ kind, alias, scopeAlias, environment: "development", name: null } as const),
    path: path.map(([name, value]) => ({ name, id: value })),
  });
  const things = [
    queue("jobs-queue", "alpha-jobs"),
    thing("worker_route", "api-route", [["route_id", id("route api")]], "main-zone"),
    thing("worker_domain", "api-domain", [["domain_id", id("domain api")]]),
    thing("zone_setting", "min-tls", [["setting_id", "min_tls_version"]], "main-zone"),
    thing("ruleset", "firewall", [["ruleset_id", id("ruleset")]], "main-zone"),
    thing("api_shield", "shield", [], "main-zone"),
    thing("access_policy", "staff-only", [
      ["app_id", uuid(7)],
      ["policy_id", uuid(8)],
    ]),
    thing("r2_bucket", "media", [["bucket_name", "alpha-media"]]),
    thing("d1_database", "main-db", [["database_id", uuid(9)]]),
    thing("worker_version", "api-v1", [
      ["script_name", "alpha-api-development"],
      ["version_id", uuid(1)],
    ]),
  ];
  const reads = MANIFEST.list().filter(({ descriptor }) => descriptor.risk === "READ");
  // A release that is registered for this Worker, so that nothing but the provider can refuse it.
  const made = workerWorld();
  const { release } = await made.build();
  const target = ref();
  const bytes = Buffer.from(
    JSON.stringify({ ...release, target, environment: target.environment }),
  );
  const store = { get: (one: Sha256) => (one === sha256(bytes) ? bytes : made.store.get(one)) };
  const host = await setUp(
    {
      allowedToolIds: CHANGE_TOOL_IDS,
      allowedOperationIds: ["change.plan", ...reads.map(({ descriptor }) => descriptor.id)],
      resourceAliases: ["api-dev", "www", ...things.map(({ alias }) => alias)],
    },
    things,
    {
      permissions: [
        ...["DNS Read", "Queues Read", "Zone Read", "Workers Routes Read", "D1 Read"],
        ...["Workers Scripts Read", "Zone Settings Read", "Zone WAF Read"],
        ...[
          "Access: Policies Read",
          "Domain API Gateway Read",
          "Workers R2 Storage Read",
          "com.cloudflare.edge.r2.bucket.read",
        ],
      ],
      changes: {
        kinds: [
          ...workerKinds({ store, health: () => Promise.resolve("healthy") }),
          ...storageKinds([]),
          ...everyNetworkKind,
        ],
        journal: new PlanJournal(":memory:"),
      },
    },
  );
  const { http, invoke } = host;
  const baselineRef = "state_does-not-exist";
  const asks: [name: string, tool: string, input: object][] = [
    ...Object.entries(wanting).map(
      ([kind, [resourceAlias, to, scope]]): [string, string, object] => [
        kind,
        "configure_resource",
        { scopeAlias: "shared", ...scope, resourceAlias, baselineRef, change: { kind, to } },
      ],
    ),
    [
      "deploy",
      "deploy_worker",
      {
        ...{ workerAlias: "api-dev", scopeAlias: "shared", baselineRef, trafficPercent: 10 },
        artifactRef: artifactRefFor(sha256(bytes)),
      },
    ],
    [
      "rollback",
      "rollback_worker",
      {
        ...{ workerAlias: "api-dev", scopeAlias: "shared", baselineRef },
        knownVersionAlias: "api-v1",
      },
    ],
  ];
  for (const [name, tool, input] of asks) {
    http.requests.length = 0;
    const got = await invoke(tool, input);
    if (name === "r2.lifecycle") {
      // The manifest has switched its read off, because no permission for it is known.
      assert.deepEqual([got.error?.code, http.requests.length], ["operation_disabled", 0]);
      continue;
    }
    // Whatever the provider says, it was asked.
    assert.ok(http.requests.length > 0, `${name}: ${JSON.stringify(got)}`);
  }

  const before = http.respond;
  const found = { id: id("alpha www"), type: "A", name: "api.example.test" };
  const lists: Record<string, object[]> = {
    dns_records: [{ ...found, content: "203.0.113.1", ttl: 300, proxied: false }],
    routes: [],
  };
  http.respond = (request, signal) => {
    const list = lists[new URL(request.url).pathname.split("/").at(-1) ?? ""];
    if (!list) return before(request, signal);
    const count = list.length;
    const result_info = { page: 1, per_page: 100, count, total_count: count, total_pages: 1 };
    return Promise.resolve(answer({ success: true, errors: [], result: list, result_info }));
  };
  const where = { ...zone, resourceAlias: "www" };
  const start = await invoke("get_change_baseline", { ...where, changeKind: "dns.record" });
  const { fields } = dataOf(start) as { fields: Values[] };
  assert.deepEqual(fields[0], { path: "/pointsTo", value: "old-origin" });
  const change = { kind: "dns.record", to: wanting["dns.record"]![1] };
  const baseline = { ...where, baselineRef: refOf(start), change };
  const { steps } = planIn(await invoke("configure_resource", baseline));
  assert.deepEqual(steps[0]?.differences, [
    { path: "/pointsTo", before: "old-origin", after: "new-origin" },
  ]);
});

test("without change kinds the host offers no plan tool", async () => {
  const { connector, world, baseline } = await queues({}, false);
  const offered = connector.tools(world.context()).map(({ name }) => name);
  assert.deepEqual(
    offered.filter((name) => CHANGE_TOOL_IDS.includes(name)),
    [],
  );
  assert.equal((await baseline()).data, null);
});

const evidenceClass = "synthetic";
function workers() {
  const w = workerWorld();
  /** Things that are not granted to anybody but the maker. */
  const hidden = new Set<string>();
  const directory: AliasDirectory = {
    resolve: (context, of) =>
      hidden.has(of.alias) && context.principalId === "agent:other"
        ? null
        : w.directory.resolve(context, of),
    aliasOf: (...asked) => w.directory.aliasOf(...asked),
  };
  const kinds = workerKinds({ store: w.store, health: () => Promise.resolve("healthy") });
  const tools = HOST_TOOLS.filter(({ id: own }) => CHANGE_TOOL_IDS.includes(own));
  const operations = manifestView(MANIFEST);
  const adapterFor = changeAdapters({
    ...{ kinds, client: w.client, directory, authorizer: w.authorizer },
    ...{ journal: w.journal, manifest: MANIFEST, clock: w.clock, evidenceClass },
  });
  const allowed = { allowed: true, reason: "ok", policyRevision: "p1", grantRevision: "g1" };
  const connector = new Connector({
    ...{ registry: new Registry(tools, operations), clock: w.clock, audit: w.audit, adapterFor },
    ...{ evidenceClass: "synthetic", log: () => undefined },
    grant: ({ projectKey, principalId, environment }) => ({
      ...{ projectKey, principalId, environment, revision: "g1" },
      ...{ allowedToolIds: new Set(CHANGE_TOOL_IDS), expiresAt: "2099-01-01T00:00:00.000Z" },
    }),
    authorize: () => Promise.resolve(allowed),
  });
  const invoke = (tool: string, input: object, signal?: AbortSignal, over = {}) =>
    w.clock.drive(connector.invoke(tool, input, w.context(over), signal));
  const where = { scopeAlias: "main" };
  const traffic = async () =>
    refOf(
      await invoke("get_change_baseline", {
        ...{ ...where, resourceAlias: "api", changeKind: "worker.deploy" },
      }),
    );
  return { ...w, invoke, traffic, hidden, on: { ...where, workerAlias: "api" } };
}

test("a release is planned, and undone by a plan of its own", async () => {
  const w = workers();
  const { releaseRef } = await w.build();
  const plan = planIn(
    await w.invoke("deploy_worker", {
      ...{ ...w.on, artifactRef: artifactRefFor(releaseRef) },
      ...{ baselineRef: await w.traffic(), trafficPercent: 10 },
    }),
  );
  assert.deepEqual(
    plan.steps.map(({ step, effect }) => [step, effect]),
    [
      ["upload", "inert"],
      ["deploy", "reversible"],
    ],
  );
  // Whoever decides sees the traffic too, although the version is not there yet.
  const { planRef: openRef } = plan;
  const other = { principalId: "agent:other" };
  const open = await w.invoke("get_change_plan", { planRef: openRef }, undefined, other);
  assert.deepEqual(planIn(open), plan);
  // Each thing is read once for the steps, not once for each name, and again for the notes.
  assert.ok(open.provenance.requests <= 19, String(open.provenance.requests));
  // Whoever may not see the upload has not seen its name.
  w.hidden.add("cache");
  const closed = await w.invoke("get_change_plan", { planRef: openRef }, undefined, other);
  assert.deepEqual(
    (closed.data as Plan).steps.map(({ change }) => change),
    ["(not granted)", "(not found)"],
  );
  assert.deepEqual([(closed.data as Plan).notes, plan.notes.length > 0], [[], true]);
  w.hidden.clear();
  // But not if another version is gone that the plan leads back to.
  const [first] = w.state.versions.splice(1, 1);
  const gone = await w.invoke("get_change_plan", { planRef: openRef }, undefined, other);
  const [upload, traffic] = (gone.data as Plan).steps;
  assert.deepEqual([upload?.step, traffic?.change], ["upload", "(not found)"]);
  w.state.versions.splice(1, 0, first!);

  // Neither the plan nor its names look like an ID that has to be hidden.
  assert.ok(!JSON.stringify(plan).includes("[provider-id]"));
  const early = await w.invoke("plan_recovery", { planRef: plan.planRef });
  assert.equal(early.error?.code, "conflict");

  const stored = w.journal.load("atlas", `pln_${plan.planDigest.slice(7, 39)}`)!;
  assert.equal((await w.run(stored)).status, "succeeded");
  const now = planIn(await w.invoke("get_change_plan", { planRef: plan.planRef }));
  assert.equal(now.state, "succeeded");
  const back = planIn(await w.invoke("plan_recovery", { planRef: plan.planRef }));
  assert.notEqual(back.planRef, plan.planRef);
  assert.deepEqual([back.state, back.steps.length], ["validated", 1]);
});

test("a rollback is planned to a version with a name", async () => {
  const w = workers();
  const input = { ...w.on, baselineRef: await w.traffic(), knownVersionAlias: "api-v1" };
  const outcome = await w.invoke("rollback_worker", input);
  const plan = planIn(outcome);
  assert.deepEqual(
    plan.steps.map(({ step }) => step),
    ["roll_back"],
  );
  assert.ok(!JSON.stringify(outcome).includes(uuid(1)));
  const wrong = await w.invoke("rollback_worker", { ...input, knownVersionAlias: "api-v9" });
  assert.equal(wrong.data, null);
});

test("a cancelled call reads no further", async () => {
  const w = workers();
  const sent = w.cloud.requests.length;
  const stop = new AbortController();
  stop.abort();
  const input = { scopeAlias: "main", resourceAlias: "api", changeKind: "worker.deploy" };
  assert.equal((await w.invoke("get_change_baseline", input, stop.signal)).data, null);
  assert.equal(w.cloud.requests.length, sent);
});

/** One made-up kind under the name of a real one, over a client that stands for a live one. */
function odd(evidenceClass: "synthetic" | "observed" = "synthetic") {
  const w = workerWorld();
  const long = "x".repeat(300);
  let state: JsonObject = {
    note: long,
    ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`f${i}`, i])),
  };
  let expected: JsonObject = { note: "y" };
  let reads = 0;
  let onRead = () => {};
  const seen: (AbortSignal | undefined)[] = [];
  const read = <T>(_: Context, call: { operationId: string }, signal?: AbortSignal) => {
    reads += 1;
    onRead();
    seen.push(signal);
    const provenance = {
      ...{ ...fixtureProvenance({ id: call.operationId, version: 1 }), requests: 1 },
      evidenceClass: "observed" as const,
    };
    return Promise.resolve(succeed({} as T, provenance));
  };
  const target = fixtureRef({ kind: "queue", alias: "jobs" });
  const kind: ChangeKind = {
    ...{ kind: "queue.configure", targetKind: "queue", baseline: "settings" },
    spec: { type: "object", additionalProperties: true },
    observers: {
      settings: async (reader, one) => {
        await reader.read("queues.get", one);
        await reader.read("queues.get", one);
        return { state };
      },
    },
    plan: () => {
      const call = {
        ...{ operationId: "queues.update", target, params: {}, files: [] },
        ...{ body: { settings: {} }, observer: "settings", expected },
      };
      const step = { ...call, id: "one", summary: long, recoverability: "compensable" as const };
      const recovery = { ...call, expected: { note: long }, summary: "back" };
      const impact = { affects: [], notes: Array<string>(21).fill("n"), quota: null, cost: null };
      return Promise.resolve({ steps: [{ ...step, recovery }], impact, recoveryLimits: [] });
    },
  };
  const adapters = changeAdapters({
    ...{ kinds: [kind], client: { read }, directory: w.directory, authorizer: w.authorizer },
    ...{ journal: w.journal, manifest: MANIFEST, clock: w.clock, evidenceClass },
  });
  const run = (
    name: string,
    input: Record<string, unknown>,
    over = {},
    stop = new AbortController(),
  ) => {
    const descriptor = HOST_TOOLS.find((one) => one.id === name)!;
    const call = {
      tool: { descriptor },
      context: w.context(over),
      input,
    } as unknown as AdmittedCall;
    return adapters(name)!(call, stop.signal);
  };
  const where = { resourceAlias: "jobs", scopeAlias: "main" };
  const baseline = (stop?: AbortController) =>
    run("get_change_baseline", { ...where, changeKind: "queue.configure" }, {}, stop);
  const count = () => reads;
  const on = (does: () => void) => void (onRead = does);
  const show = (value: JsonObject) => void (state = value);
  const expect = (value: JsonObject) => void (expected = value);
  return { ...w, run, where, baseline, count, on, seen, show, expect };
}

test("what is cut is named, and live data is not called synthetic", async () => {
  const w = odd();
  const start = await w.baseline();
  assert.deepEqual(
    [start.status, start.provenance.coverage.missing, start.provenance.evidenceClass],
    ["partial", ["state/fields", "state/values"], "observed"],
  );
  assert.equal(start.provenance.requests, 2);
  const { baselineRef, fields } = start.data as { baselineRef: string; fields: Values[] };
  assert.equal(fields.length, 500);
  assert.equal(fields[499]?.path, "(more)");
  assert.match(fields[499].value, /^2 rows, sha256:/);
  const change = { kind: "queue.configure", to: {} };
  const findingRef = "fnd_example01";
  const made = await w.run("configure_resource", { ...w.where, baselineRef, findingRef, change });
  const missing = ["plan/notes", "plan/summaries", "plan/values"];
  assert.deepEqual([made.status, made.provenance.coverage.missing], ["partial", missing]);
  const { planRef, planDigest } = made.data as Plan;
  const stored = w.journal.load("atlas", `pln_${planDigest.slice(7, 39)}`);
  assert.equal(stored?.plan.intent?.findingRef, findingRef);

  // No request is needed to read it, and it is still about live data.
  const again = await w.run("get_change_plan", { planRef });
  assert.deepEqual([again.provenance.requests, again.provenance.evidenceClass], [0, "observed"]);
  const elsewhere = await w.run("get_change_plan", { planRef }, { environment: "production" });
  assert.equal(elsewhere.error?.code, "not_found");
  const short = await w.run("get_change_plan", { planRef: "plan_AAAAAAAAAAAA" });
  assert.equal(short.error?.code, "invalid_request");
});

test("each item of a list has a row, and nothing in a text is invisible or half a secret", async () => {
  const names = Array.from({ length: 11 }, (_, i) => `audience-${i}-${"n".repeat(40)}`);
  const w = odd();
  const digits = "a1".repeat(16);
  w.show({ include: names, rules: [{ name: "x", days: 1 }], order: ["a", "b"], none: [] });
  const start = (await w.baseline()).data as { baselineRef: string; fields: Values[] };
  assert.deepEqual(
    start.fields.slice(0, 2).map(({ path }) => path),
    ["/include/0", "/include/1"],
  );
  assert.deepEqual(start.fields.slice(-5), [
    { path: "/rules/0/name", value: "x" },
    { path: "/rules/0/days", value: "1" },
    { path: "/order/0", value: "a" },
    { path: "/order/1", value: "b" },
    { path: "/none", value: "[]" },
  ]);
  const planned = async (expected: JsonObject) => {
    w.expect(expected);
    const change = { kind: "queue.configure", to: {} };
    const { baselineRef } = (await w.baseline()).data as { baselineRef: string };
    const made = await w.run("configure_resource", { ...w.where, baselineRef, change });
    return (made.data as Plan).steps[0]!.differences;
  };
  // Those that stay are there as well, so two plans that keep different ones look different.
  const include = await planned({ include: [...names.slice(1), "new"] });
  assert.equal(include.length, 12);
  assert.deepEqual(include[0], { path: "/include/0", before: names[0], after: "(none)" });
  // Its place is the new one.
  assert.deepEqual(include[1], { path: "/include/0", before: names[1], after: names[1] });
  assert.deepEqual(include[11], { path: "/include/10", before: "(none)", after: "new" });
  assert.deepEqual(await planned({ order: ["b", "a"] }), [
    { path: "/order/0", before: "a", after: "b" },
    { path: "/order/1", before: "b", after: "a" },
  ]);
  // The same item twice is not a set.
  assert.deepEqual(await planned({ order: ["a", "b", "b"] }), [
    { path: "/order/0", before: "a", after: "a" },
    { path: "/order/1", before: "b", after: "b" },
    { path: "/order/2", before: "(none)", after: "b" },
  ]);
  assert.deepEqual(await planned({ rules: [{ name: "x", days: 2 }] }), [
    { path: "/rules/0/days", before: "1", after: "2" },
    { path: "/rules/0/name", before: "x", after: "x" },
  ]);

  // Different values never look the same.
  const alike = [null, "null", 1, "1", "(none)", "a\nb", "a\\u{a}b", "a\\nb"];
  w.show({ alike });
  const told = ((await w.baseline()).data as { fields: Values[] }).fields.map((one) => one.value);
  assert.deepEqual(told.slice(0, 5), ["null", '"null"', "1", '"1"', '"(none)"']);
  assert.equal(new Set(told).size, alike.length);

  // Neither half of this looks like a secret alone.
  const phrase = "correct-horse-battery";
  w.show({ cfg: { password: phrase, name: phrase }, password: [phrase] });
  const withheld = await w.baseline();
  assert.deepEqual(
    (withheld.data as { fields: Values[] }).fields.map(({ value }) => value),
    ["(withheld)", phrase, "(withheld)"],
  );
  assert.deepEqual(withheld.provenance.coverage.missing, ["state/values"]);
  const [secret] = await planned({ cfg: { password: "another-horse-battery" } });
  assert.deepEqual(secret, { path: "/cfg/password", before: "(withheld)", after: "(withheld)" });

  w.show({ id: digits });
  const hidden = await w.baseline();
  assert.deepEqual(hidden.provenance.coverage.missing, ["state/values"]);

  const texts = {
    odd: "a\nb\u001b[31m\u202ec",
    id: `${"-".repeat(140)}${digits}`,
    key: `${"-".repeat(140)} password=${"k".repeat(40)}`,
    long: `${"y".repeat(151)}\u{1f600}${"y".repeat(100)}`,
  };
  w.show(texts);
  const got = await w.baseline();
  assert.equal(got.status, "partial");
  const values = (got.data as { fields: Values[] }).fields.map(({ value }) => value);
  assert.equal(values[0], "a\\u{a}b\\u{1b}[31m\\u{202e}c");
  assert.equal(values[1], `${"-".repeat(140)}[provider-id]`);
  assert.equal(values[2], "(withheld)");
  assert.match(values[3]!, /^y{151}… \(253 characters, sha256:[0-9a-f]{8}\)$/);
  w.show({ long: `${texts.long.slice(0, -1)}z` });
  const other = ((await w.baseline()).data as { fields: Values[] }).fields[0]!.value;
  assert.notEqual(other, values[3]);
});

test("a refusal before the first read is labelled as the host is", async () => {
  const w = odd("observed");
  const got = await w.run("get_change_plan", { planRef: planRefFor(`pln_${"0".repeat(32)}`) });
  assert.deepEqual([got.error?.code, got.provenance.evidenceClass], ["not_found", "observed"]);
});

test("a call that is cancelled halfway reads no further", async () => {
  const w = odd();
  const stop = new AbortController();
  w.on(() => {
    stop.abort();
  });
  assert.equal((await w.baseline(stop)).error?.code, "cancelled");
  assert.deepEqual([w.count(), w.seen], [1, [stop.signal]]);

  // Also while it is found out what somebody else may see.
  w.on(() => undefined);
  const { baselineRef } = (await w.baseline()).data as { baselineRef: string };
  const change = { kind: "queue.configure", to: {} };
  const made = await w.run("configure_resource", { ...w.where, baselineRef, change });
  const again = new AbortController();
  w.on(() => {
    again.abort();
  });
  const { planRef } = made.data as Plan;
  const reader = { principalId: "agent:other" };
  const got = await w.run("get_change_plan", { planRef }, reader, again);
  assert.equal(got.error?.code, "cancelled");
});

test("the tools are closed, and none of them creates, deletes or carries out", () => {
  const tools = withChanges(CATALOGUE).filter(({ id: own }) => CHANGE_TOOL_IDS.includes(own));
  assert.equal(tools.length, 6);
  for (const tool of tools) {
    const draft = CATALOGUE.find(({ id: own }) => own === tool.id)!;
    assert.deepEqual(schemaProblems(tool.inputSchema, "input"), []);
    assert.deepEqual(schemaProblems(tool.outputSchema, "output"), []);
    assert.equal(tool.version, draft.version + 1);
    assert.ok(["READ", "PLAN"].includes(tool.risk));
  }
  assert.deepEqual(
    CONFIGURABLE.filter((kind) => /create|delete|deploy|rollback|migrat|secret/.test(kind)),
    [],
  );
  assert.throws(() => withChanges(CATALOGUE.slice(1, 5)), /not in the catalogue/);
});
