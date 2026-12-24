import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ApprovalUse,
  type HttpRequest,
  type MutationCall,
  type ResourceRef,
} from "@generatedart/cloudflare";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport } from "@generatedart/cloudflare/core/transport";
import { readProblem } from "../../../src/identity/broker/read.ts";
import { createIdentity, requestDigest } from "@generatedart/cloudflare/identity/policy";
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

  constructor() {
    const http = new Recorder();
    super({ http });
    this.identity = createIdentity({
      ...{ path: ":memory:", http, clock: this.clock },
      keys: [keys.issuer.trusted, keys.operator.trusted, keys.owner.trusted],
      manifest: (name) => MANIFEST.list().find((e) => e.descriptor.id === name),
      vault: { read: (name, generation) => this.vaultRead(`${name}/${generation}`) },
      planIsCurrent: () => Promise.resolve(true),
    });
    const { grants, policy, broker, log } = this.identity;
    this.client = new CloudflareTransport({
      ...{ manifest: MANIFEST, http, clock: this.clock, random: () => 1 },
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

async function connected(): Promise<Connected> {
  const world = new Connected();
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
type Sent = Pick<HttpRequest, "headers" | "body">;
/** Approves the bytes that the transport will really send. */
function approve(world: Connected, sent: Sent): ApprovalUse {
  const operationId = "workers.settings.update";
  const requestDigests = [requestDigest({ operationId, query: "", ...sent })];
  return world.approve(wish(), {}, { requestDigests });
}
const call = (approval: ApprovalUse, over: Partial<MutationCall> = {}): MutationCall => ({
  ...{ operationId: "workers.settings.update", target: ref(), body, approval },
  beforeDigest: null,
  ...over,
});
/** What the transport builds for this change, learned from a run whose signature is refused. */
async function bytes(): Promise<Sent> {
  const world = await connected();
  const { broker } = world.identity;
  const acquire = broker.acquire.bind(broker);
  let built: Sent = { headers: {}, body: null };
  broker.acquire = async (context, descriptor) => {
    const lease = await acquire(context, descriptor);
    return {
      ...lease,
      sign: (request) => {
        built = request;
        return lease.sign(request);
      },
    };
  };
  const got = await world.change(call(approve(world, built)));
  assert.equal(got.status, "denied");
  assert.equal(world.sent, 0);
  return built;
}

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
    const sent = await bytes();
    const world = await connected();
    const approval = approve(world, sent);
    const early = await world.change(call(approval));
    assert.deepEqual([early.status, world.sent], ["denied", 0], "the approval was not used yet");
    const context = world.context();
    assert.equal((await world.identity.policy.consume(context, approval)).allowed, true);
    const other = await world.change(call(approval, { body: { settings: { mode: "slow" } } }));
    assert.deepEqual([other.status, world.sent], ["denied", 0], "another body");
    // The provider clearly refuses. Trying again is another request, so it needs another approval.
    world.http.respond = () => Promise.resolve(answer({ success: false, errors: [] }, 429));
    assert.equal((await world.change(call(approval))).status, "unavailable");
    world.clock.advance(1500);
    world.http.respond = () => Promise.resolve(answer({ success: true, errors: [], result: {} }));
    assert.equal((await world.change(call(approval))).data, null);
    assert.equal(world.sent, 1);
    const second = approve(world, sent);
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
            ...{ ...database, environment: "development", name: null, objectPrefixes: null },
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
      assert.ok(await lease.sign(good));
      for (const change of changes) {
        await assert.rejects(lease.sign({ ...good, ...change }), /policy_denied: \w+_differs/);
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

  it("compares the fields of a read that a caller may fill in", () => {
    const entry = MANIFEST.get("telemetry.events.query");
    const headers = { "content-type": "application/json" };
    const problem = (body: string) => readProblem(entry, "", { headers, body });
    assert.equal(problem('{"queryId":"q","limit":5}'), null);
    for (const body of [
      '{"other":1}',
      '{"limit":1,"limit":2}',
      "[]",
      "null",
      "{",
      '{ "limit":1}',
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
    const sent = await bytes();
    const world = await connected();
    const approval = approve(world, sent);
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
