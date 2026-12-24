import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ApprovalUse,
  type HttpRequest,
  type MutationCall,
  parseDescriptor,
  type ResourceRef,
} from "@generatedart/cloudflare";
import {
  MANIFEST,
  type ManifestEntry,
  OperationManifest,
} from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport } from "@generatedart/cloudflare/core/transport";
import { readProblem } from "../../../src/identity/broker/read.ts";
import { createIdentity } from "@generatedart/cloudflare/identity/policy";
import {
  account,
  answer,
  at,
  grant,
  id,
  keys,
  maps,
  ref,
  Recorder,
  type Wish,
  World,
} from "../grants/world.ts";

// The real transport (#76) and manifest (#73) on top of the real identity ports. Only the
// provider, the vault and the signing keys are fixtures.

const ALLOWED = [
  ...["workers.scripts.list", "workers.settings.get", "workers.settings.update"],
  ...["workers.versions.create", "workers.scripts.delete", "dns.records.list"],
];
const PERMISSIONS = [
  ...["Workers Scripts Read", "DNS Read"].map((name) => ["read", name] as const),
  ["dev-write", "Workers Scripts Write"] as const,
];

class Connected extends World {
  override readonly identity: World["identity"];
  readonly client: CloudflareTransport;

  constructor(manifest = MANIFEST) {
    const http = new Recorder();
    super({ http });
    this.identity = createIdentity({
      ...{ path: ":memory:", http, clock: this.clock },
      keys: [keys.issuer.trusted, keys.operator.trusted, keys.owner.trusted],
      manifest,
      localOperations: [],
      vault: { read: (name, generation) => this.vaultRead(`${name}/${generation}`) },
      planIsCurrent: () => Promise.resolve(true),
    });
    const { grants, policy, broker, log } = this.identity;
    this.client = new CloudflareTransport({
      ...{ manifest, http, clock: this.clock, random: () => 1 },
      ...{ directory: grants, authorizer: policy, broker, audit: log },
    });
  }

  read(operationId: string, target: ResourceRef, over = {}) {
    return this.clock.drive(this.client.read(this.context(over), { operationId, target }));
  }
  change(call: MutationCall, over = {}) {
    return this.clock.drive(this.client.mutate(this.context(over), call));
  }
}

async function connected(manifest = MANIFEST): Promise<Connected> {
  const world = new Connected(manifest);
  for (const map of Object.values(maps)) {
    world.identity.grants.loadMap(keys.issuer.seal("resource-map", map));
  }
  const allowedOperationIds = ALLOWED;
  world.load(
    grant({ allowedOperationIds }),
    grant({ principalId: "ops-a", role: "operator", allowedOperationIds }),
    grant({
      ...{ projectKey: "beta", principalId: "model-b", resourceAliases: ["api-dev"] },
      allowedOperationIds,
    }),
  );
  for (const use of ["read", "dev-write"] as const) {
    const permissions = PERMISSIONS.filter(([kind]) => kind === use).map(([, name]) => name);
    await world.credential(`alpha-${use}`, use, { permissions });
  }
  world.http.requests.length = 0;
  return world;
}

const body = { settings: { mode: "fast" } };
const wish = (): Wish => ({
  descriptor: MANIFEST.get("workers.settings.update").descriptor,
  target: ref(),
});
const proposal = {
  ...{ operationId: "workers.settings.update", target: ref(), params: {}, body, files: [] },
};
const approve = (world: Connected): ApprovalUse =>
  world.approve({ ...wish(), body: JSON.stringify(body) });
const call = (approval: ApprovalUse, over: Partial<MutationCall> = {}): MutationCall => ({
  ...{ operationId: proposal.operationId, target: ref(), body, approval },
  ...{ proposed: proposal, beforeDigest: null },
  ...over,
});

const TELEMETRY = "telemetry.events.query";
/** It is off until somebody asked the provider. This is what happens once it is on. */
const ENABLED = new OperationManifest(
  MANIFEST.list().map((entry) =>
    entry.descriptor.id === TELEMETRY
      ? { ...entry, descriptor: { ...entry.descriptor, disabledReason: null } }
      : entry,
  ),
);

describe("with the real transport", () => {
  it("reads what was granted, and lets an adapter name only that", async () => {
    const world = await connected();
    const listed = ["alpha-api-development", "alpha-api-production", "beta-only", "unmapped"];
    world.http.respond = () =>
      Promise.resolve(
        answer({ success: true, errors: [], result: listed.map((script) => ({ id: script })) }),
      );
    const got = await world.read("workers.scripts.list", account());
    assert.equal(got.status, "ok");
    const names = (got.data as { id: string }[]).flatMap((item) => {
      const found = world.identity.grants.aliasOf(world.context(), "worker", "shared", item.id);
      return found === null ? [] : [found.alias];
    });
    assert.deepEqual(names, ["api-dev"]);
    const zone = ref({ kind: "zone", alias: "main-zone", scopeAlias: "main-zone" });
    world.http.respond = () => Promise.resolve(answer({ success: true, errors: [], result: [] }));
    assert.equal((await world.read("dns.records.list", zone)).status, "ok");
    assert.deepEqual(world.identity.log.verify("alpha").problems, []);
  });

  it("sends nothing for a refused read, and records the refusal", async () => {
    const cases: [string, ResourceRef, object][] = [
      ["workers.settings.get", ref({ alias: "beta-only" }), {}],
      ["workers.settings.get", ref({ alias: "api", environment: "production" }), {}],
      ["workers.settings.get", ref(), { principalId: "nobody" }],
      ["workers.settings.get", ref(), { deadline: at(0) }],
      ["queues.list", account(), {}],
      ["workers.scripts.delete", ref(), {}],
      ["nothing.at.all", ref(), {}],
    ];
    const world = await connected();
    for (const [operationId, target, over] of cases) {
      const got = await world.read(operationId, target, over);
      assert.equal(got.data, null, operationId);
    }
    assert.equal(world.sent, 0);
    const report = world.identity.log.verify("alpha");
    assert.deepEqual(report.problems, []);
    assert.ok(report.receipts >= 5);
  });

  it("drops an answer when the grant ends while the provider works", async () => {
    const world = await connected();
    world.http.respond = () => {
      world.identity.grants.revokeGrant(world.context(), "left");
      return Promise.resolve(answer({ success: true, errors: [], result: { note: "too late" } }));
    };
    const got = await world.read("workers.settings.get", ref());
    assert.deepEqual([got.data, world.sent], [null, 1]);
    assert.ok(!JSON.stringify(got).includes("too late"));
  });

  it("carries out an approved change once, with exactly the approved bytes", async () => {
    const world = await connected();
    const approval = approve(world);
    const early = await world.change(call(approval));
    assert.deepEqual([early.status, world.sent], ["denied", 0], "the approval was not used yet");
    const context = world.context();
    assert.equal((await world.identity.policy.consume(context, approval)).allowed, true);
    const other = await world.change(call(approval, { body: { settings: { mode: "slow" } } }));
    assert.deepEqual([other.data, world.sent], [null, 0], "another body");
    // The provider clearly refuses. Trying again is another request, so it needs another approval.
    world.http.respond = () => Promise.resolve(answer({ success: false, errors: [] }, 429));
    assert.equal((await world.change(call(approval))).status, "unavailable");
    world.clock.advance(1500);
    world.http.respond = () => Promise.resolve(answer({ success: true, errors: [], result: {} }));
    assert.equal((await world.change(call(approval))).data, null);
    assert.equal(world.sent, 1);
    const second = approve(world);
    assert.equal((await world.identity.policy.consume(context, second)).allowed, true);
    assert.equal((await world.change(call(second))).status, "ok");
    assert.equal(world.sent, 2);
    for (const used of [approval, second]) {
      assert.equal((await world.change(call(used))).data, null, "done is done");
    }
    assert.equal(world.sent, 2);
    assert.deepEqual(world.identity.log.verify("alpha").problems, []);
  });

  it("signs a read only with the content that was reviewed", async () => {
    const world = await connected();
    const { broker, grants } = world.identity;
    grants.loadGrant(
      keys.issuer.seal("project-grant", {
        ...grant({ allowedOperationIds: ["d1.schema.inspect", "dns.records.list"] }),
        ...{ revision: 2, resourceAliases: ["real-db"] },
      }),
    );
    const database = { kind: "d1_database", alias: "real-db", scopeAlias: "shared" } as const;
    grants.loadMap(
      keys.issuer.seal("resource-map", {
        ...{ ...maps.alpha, revision: 2 },
        resources: [
          {
            ...{ ...database, environment: "development", name: null },
            path: [{ name: "database_id", id: id("real db") }],
          },
        ],
      }),
    );
    broker.revoke("alpha-read");
    await world.credential("alpha-both", "read", { permissions: ["D1 Read", "DNS Read"] });
    world.http.requests.length = 0;
    let built: HttpRequest | undefined;
    world.http.respond = (request) => {
      built = request;
      return Promise.resolve(answer({ success: true, errors: [], result: [] }));
    };
    const attempt = async (operationId: string, changes: Partial<HttpRequest>[]) => {
      const { descriptor } = MANIFEST.get(operationId);
      const lease = await broker.acquire(world.context(), descriptor);
      const { headers, ...rest } = built as HttpRequest;
      const { authorization: _secret, ...own } = headers;
      const good = { ...rest, headers: own };
      assert.ok(await lease.sign(good, null));
      for (const change of changes) {
        await assert.rejects(
          lease.sign({ ...good, ...change }, null),
          /policy_denied: \w+_differs/,
        );
      }
    };
    assert.equal((await world.read("d1.schema.inspect", ref(database))).error, null);
    const json = { "content-type": "application/json" };
    await attempt("d1.schema.inspect", [
      { body: null },
      { body: JSON.stringify({ sql: "SELECT email FROM users; DROP TABLE users" }) },
      { body: Buffer.from(String((built as HttpRequest).body)) },
      { headers: {} },
      { headers: { "content-type": "text/plain" } },
      { url: `${(built as HttpRequest).url}?raw=1` },
    ]);
    const zone = ref({ kind: "zone", alias: "main-zone", scopeAlias: "main-zone" });
    assert.equal((await world.read("dns.records.list", zone)).error, null);
    const [address = ""] = (built as HttpRequest).url.split("?");
    await attempt("dns.records.list", [
      ...["account.id=x", "type=A&type=TXT", "type=NONE", "typ%65=A", "page=1&page=2"].map(
        (query) => ({ url: `${address}?${query}` }),
      ),
      { headers: json },
    ]);
  });

  it("signs a query over an account only for a Worker that the caller holds", async () => {
    const world = await connected(ENABLED);
    const { broker } = world.identity;
    world.load(
      grant({ revision: 2, allowedOperationIds: [TELEMETRY], resourceAliases: ["api-dev"] }),
    );
    broker.revoke("alpha-read");
    const { descriptor } = ENABLED.get(TELEMETRY);
    await world.credential("alpha-telemetry", "read", {
      permissions: [...descriptor.permissionCandidates],
    });
    world.http.requests.length = 0;
    let built: HttpRequest | undefined;
    world.http.respond = (request) => {
      built = request;
      return Promise.resolve(answer({ success: true, errors: [], result: {} }));
    };
    const caller = { kind: "filter", key: "x", operation: "eq", type: "string", value: "y" };
    const ask = (target: ResourceRef) =>
      world.clock.drive(
        world.client.read(world.context(), {
          ...{ operationId: TELEMETRY, target },
          params: { parameters: { filterCombination: "or", filters: [caller] }, limit: 5 },
        }),
      );
    assert.equal((await ask(ref({ alias: "beta-only" }))).data, null);
    assert.equal((await ask(ref({ alias: "jobs-dev" }))).data, null, "mapped and not granted");
    assert.equal(world.sent, 0);
    assert.equal((await ask(ref())).error, null);
    assert.equal(world.sent, 1);
    const { headers, ...rest } = built as HttpRequest;
    const { authorization: _secret, ...own } = headers;
    const content = JSON.parse(String(rest.body)) as {
      parameters: { filters: Record<string, unknown>[] };
    };
    const [dataset, worker, group] = content.parameters.filters;
    assert.equal(group?.["kind"], "group");
    const lease = await broker.acquire(world.context(), descriptor);
    const sign = (changes: object, parameters: object = {}) => {
      const changed = { ...content, ...changes };
      if (!("parameters" in changes)) {
        changed.parameters = { ...content.parameters, ...parameters };
      }
      return lease.sign({ ...rest, headers: own, body: JSON.stringify(changed) }, null);
    };
    assert.ok(await sign({}));
    assert.ok(await sign({}, { filters: [dataset, worker] }), "without filters of the caller");
    const named = (value: unknown) => ({ filters: [dataset, { ...worker, value }, group] });
    for (const [changes, parameters] of [
      ...["beta-only", "alpha-jobs-development", "", null].map((name) => [{}, named(name)]),
      ...[[worker, group], [dataset, group], [dataset], [], null].map((f) => [{}, { filters: f }]),
      [{}, { filters: [dataset, worker, group, group] }],
      [{}, { filters: [dataset, worker, caller] }],
      [{}, { filters: [{ ...group, filters: [dataset, worker] }] }],
      [{}, { filters: [dataset, { ...worker, operation: "neq" }, group] }],
      [{}, { filters: [{ ...dataset, value: "other" }, worker, group] }],
      [{}, { filterCombination: "or" }],
      [{}, { datasets: ["everything"] }],
      [{ parameters: undefined }],
      [{ parameters: [] }],
      [{ view: "traces" }],
      [{ view: undefined }],
      [{ dry: false }],
      [{ dry: undefined }],
      [{ other: 1 }],
    ] as [object, object?][]) {
      const label = JSON.stringify([changes, parameters]);
      await assert.rejects(sign(changes, parameters), /policy_denied/, label);
    }
  });

  const metric = (document: string): ManifestEntry => ({
    descriptor: parseDescriptor({
      ...{ id: "metrics.worker", version: 1, transport: "graphql", method: "POST" },
      ...{ path: "worker_requests", scope: "account", targetKind: "worker", risk: "READ" },
      ...{ dataClass: "metadata", pagination: { mode: "single", maxPageSize: null } },
      ...{ permissionCandidates: ["Account Analytics Read"], entitlement: null },
      ...{ sourceRevision: "d".repeat(40), disabledReason: null },
    }),
    query: {
      ...{ type: "object", additionalProperties: false, required: ["since"] },
      properties: { since: { type: "string" } },
    },
    ...{ paging: null, itemsAt: "", body: null, document },
  });
  const measured = async (entry: ManifestEntry) => {
    const world = await connected(new OperationManifest([...MANIFEST.list(), entry]));
    const { broker } = world.identity;
    const allowedOperationIds = [entry.descriptor.id];
    world.load(grant({ revision: 2, allowedOperationIds, resourceAliases: ["api-dev"] }));
    broker.revoke("alpha-read");
    const permissions = [...entry.descriptor.permissionCandidates];
    await world.credential("alpha-metrics", "read", { permissions });
    world.http.requests.length = 0;
    const ask = (target: ResourceRef) =>
      world.clock.drive(
        world.client.read(world.context(), {
          ...{ operationId: entry.descriptor.id, target, params: { since: "today" } },
        }),
      );
    return { world, broker, ask };
  };

  it("signs a GraphQL query only word for word, for what the caller holds", async () => {
    const document =
      "query ($accountTag: string, $scriptName: string, $since: Time) { viewer(a: $accountTag) }";
    const entry = metric(document);
    const { world, broker, ask } = await measured(entry);
    let built: HttpRequest | undefined;
    world.http.respond = (request) => {
      built = request;
      return Promise.resolve(answer({ data: { viewer: 1 }, errors: null }));
    };
    for (const alias of ["beta-only", "jobs-dev"]) {
      assert.equal((await ask(ref({ alias }))).data, null);
    }
    assert.equal(world.sent, 0);
    assert.equal((await ask(ref())).error, null);
    assert.equal(world.sent, 1);
    const { headers, ...rest } = built as HttpRequest;
    const { authorization: _secret, ...own } = headers;
    const { variables } = JSON.parse(String(rest.body)) as { variables: object };
    const lease = await broker.acquire(world.context(), entry.descriptor);
    const sign = (content: object, over: Partial<HttpRequest> = {}) =>
      lease.sign(
        {
          ...rest,
          headers: own,
          body: JSON.stringify({ query: document, variables, ...content }),
          ...over,
        },
        null,
      );
    assert.ok(await sign({}));
    for (const change of [
      { scriptName: "beta-only" },
      { scriptName: "alpha-jobs-development" },
      { scriptName: null },
      { scriptName: undefined },
      { accountTag: id("account own") },
      { accountTag: undefined },
      { since: 5 },
      { since: undefined },
      { zoneTag: id("zone main") },
    ]) {
      const changed = { variables: { ...variables, ...change } };
      await assert.rejects(sign(changed), /policy_denied/, JSON.stringify(change));
    }
    for (const change of [
      { query: `${document} ` },
      { query: "{ viewer { accounts { accountTag } } }" },
      { variables: [] },
      { variables: undefined },
      { operationName: "other" },
    ]) {
      await assert.rejects(sign(change), /policy_denied/, JSON.stringify(change));
    }
    for (const over of [
      { url: `${rest.url}?x=1` },
      { url: `${rest.url}/` },
      { headers: { accept: "application/json" } },
      { body: null },
      { body: String(rest.body).replace("{", '{"query":"{ all }",') },
    ]) {
      await assert.rejects(sign({}, over), /policy_denied/, JSON.stringify(over));
    }
  });

  it("refuses a GraphQL query that is about more than its target", async () => {
    for (const document of [
      "query ($scriptName: string, $since: Time) { viewer }",
      "query ($accountTag: string, $since: Time) { viewer }",
      "query ($accountTag: string, $scriptName: string, $since: Time, $queueId: string) { viewer }",
    ]) {
      const { world, ask } = await measured(metric(document));
      assert.equal((await ask(ref())).data, null, document);
      assert.equal(world.sent, 0);
    }
  });

  it("compares the fields of a read that a caller may fill in", () => {
    const entry = ENABLED.get(TELEMETRY);
    const headers = { "content-type": "application/json" };
    const problem = (body: string) => readProblem(ENABLED, entry, "", { headers, body });
    assert.equal(problem('{"queryId":"q","limit":5,"dry":true}'), null);
    for (const body of [
      '{"other":1,"dry":true}',
      '{"limit":5}',
      '{"limit":5,"dry":false}',
      '{"limit":1,"limit":2,"dry":true}',
      "[]",
      "null",
      "{",
      '{ "limit":1,"dry":true}',
    ]) {
      assert.equal(problem(body), "body_differs", body);
    }
  });

  it("can hold a credential for every permission that an operation names", async () => {
    const world = await connected();
    const names = MANIFEST.list().flatMap((e) => e.descriptor.permissionCandidates);
    // This one is not a permission. It marks the check of a token, which the broker does itself.
    const permissions = [...new Set(names)].filter((name) => name !== "(any active token)");
    assert.ok(permissions.some((name) => name.includes(".")));
    for (const [i, name] of permissions.entries()) {
      world.identity.broker.register({
        ...{ alias: `all-${i}`, projectKey: "alpha", environment: "production" },
        ...{ accountAlias: "shared", use: "read", tokenType: "account", permissions: [name] },
      });
    }
  });

  it("leaves a change open when its answer is lost", async () => {
    const world = await connected();
    const approval = approve(world);
    await world.identity.policy.consume(world.context(), approval);
    world.http.respond = () => Promise.resolve(answer("bad gateway", 502));
    assert.equal((await world.change(call(approval))).status, "unknown");
    assert.equal(world.identity.log.open("alpha").length, 1);
    const again = await world.change(call(approval));
    assert.deepEqual([again.data, world.sent], [null, 1]);
    // The same request is refused early. That says nothing about the first try.
    const other = ref({ environment: "production" });
    await world.change(call(approval, { target: other }));
    const early = { kind: "result", status: "denied", errorCode: "policy_denied" } as const;
    await world.identity.log.append(world.event(world.context(), wish(), { ...early, attempt: 0 }));
    assert.equal(world.identity.log.open("alpha").length, 1);
    assert.deepEqual(world.identity.log.verify("alpha").problems, []);
    const reading = { kind: "reconciliation", status: "ok" } as const;
    await world.identity.log.append(
      world.event(world.ops(), { ...wish(), use: approval }, reading),
    );
    assert.deepEqual(world.identity.log.open("alpha"), []);
  });

  it("is quick enough for a person not to notice", async (t) => {
    const world = await connected();
    world.http.respond = () => Promise.resolve(answer({ success: true, errors: [], result: {} }));
    const times: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const start = performance.now();
      const got = await world.read("workers.settings.get", ref());
      times.push(performance.now() - start);
      assert.equal(got.status, "ok");
    }
    assert.equal(world.sent, 200);
    times.sort((a, b) => a - b);
    // Reported and not checked, because it depends on the machine.
    t.diagnostic(`200 reads, 200 requests, p95 ${(times[189] ?? 0).toFixed(1)} ms`);
  });

  it("shows no token and no hidden name in outcomes", async () => {
    const world = await connected();
    const outcomes = [
      await world.read("workers.settings.get", ref()),
      await world.read("workers.settings.get", ref({ alias: "beta-only" })),
    ];
    const text = JSON.stringify(outcomes);
    for (const hidden of ["fixture-token", id("account shared"), "beta-only"]) {
      assert.ok(!text.includes(hidden), hidden);
    }
  });
});
