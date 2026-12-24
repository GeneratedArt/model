import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { Context, ResourceRef } from "../../../src/core/contracts/index.ts";
import { ShapeError, UntrustedError } from "../../../src/identity/grants/index.ts";
import { fits } from "../../../src/identity/grants/registry.ts";
import {
  account,
  at,
  grant,
  id,
  keys,
  maps,
  ops,
  readSettings,
  ready,
  ref,
  withFile,
  World,
} from "./world.ts";

const why = (world: World, over: Partial<Context> = {}) => {
  const held = world.identity.grants.holdings(world.context(over));
  return "reason" in held ? held.reason : "held";
};
const sees = (world: World, target: ResourceRef, over: Partial<Context> = {}) =>
  world.identity.grants.resolve(world.context(over), target) !== null;
const beta = { projectKey: "beta", principalId: "model-b" };

describe("project grants", () => {
  it("gives a new project nothing", async () => {
    const world = await ready();
    const context = { projectKey: "delta", principalId: "model-d" };
    assert.equal(why(world, context), "no_grant");
    assert.equal(world.identity.grants.view(world.context(context)), null);
    const got = await world.run(world.context(context), readSettings);
    assert.deepEqual([got, world.sent], [{ sent: false, reason: "no_grant" }, 0]);
  });

  it("resolves the same name to each project's own resource", async () => {
    const world = await ready();
    for (const [projectKey, principalId, scopeAlias] of [
      ["alpha", "model-a", "shared"],
      ["beta", "model-b", "shared"],
      ["gamma", "model-c", "own"],
    ] as const) {
      const target = ref({ scopeAlias });
      const got = await world.run(world.context({ projectKey, principalId }), {
        ...readSettings,
        target,
      });
      assert.equal(got.sent, true);
    }
    assert.deepEqual(
      world.http.requests.map((r) => r.url.split("/v4")[1]),
      [
        `/accounts/${id("account shared")}/workers/scripts/alpha-api-development/settings`,
        `/accounts/${id("account shared")}/workers/scripts/beta-api-development/settings`,
        `/accounts/${id("account own")}/workers/scripts/gamma-api-development/settings`,
      ],
    );
  });

  it("answers the same for what is hidden and for what does not exist", async () => {
    const world = await ready();
    assert.ok(sees(world, ref()) && sees(world, account()));
    for (const target of [
      ref({ alias: "beta-only" }),
      ref({ alias: "nothing-here" }),
      ref({ alias: "api" }),
      ref({ alias: "api", environment: "production" }),
      ref({ kind: "dns_record" }),
      ref({ scopeAlias: "main-zone" }),
      ref({ scopeAlias: "own" }),
      account({ alias: "own", scopeAlias: "own" }),
      ref({ kind: "zone", alias: "main-zone", scopeAlias: "own" }),
    ]) {
      assert.ok(!sees(world, target), JSON.stringify(target));
    }
  });

  it("needs the zone as well as what the zone owns", async () => {
    const world = await ready();
    const www = ref({ kind: "dns_record", alias: "www", scopeAlias: "main-zone" });
    assert.ok(sees(world, www));
    world.load(grant({ zoneAliases: [], revision: 2 }));
    assert.ok(!sees(world, www));
    world.load(grant({ resourceAliases: [], revision: 3 }));
    assert.ok(!sees(world, www));
    assert.ok(sees(world, ref({ kind: "zone", alias: "main-zone", scopeAlias: "main-zone" })));
    world.load(grant({ accountTarget: false, revision: 4 }));
    assert.ok(!sees(world, account()) && sees(world, ref()));
  });

  it("keeps environments and accounts apart, even if a grant names too much", async () => {
    const world = await ready();
    const { grants } = world.identity;
    const map = {
      ...maps.alpha,
      revision: 2,
      accounts: [...maps.alpha.accounts, { alias: "own", id: id("account own") }],
      zones: [
        ...maps.alpha.zones,
        { alias: "far-zone", accountAlias: "own", id: id("zone far"), name: null },
      ],
    };
    grants.loadMap(keys.issuer.seal("resource-map", map));
    const resourceAliases = ["api-dev", "api"];
    world.load(grant({ revision: 2, resourceAliases, zoneAliases: ["main-zone", "far-zone"] }));
    const held = grants.holdings(world.context());
    assert.ok("items" in held);
    assert.deepEqual(
      held.items.map((item) => item.ref.alias),
      ["shared", "main-zone", "api-dev"],
    );
  });

  it("fits an operation only to a thing its path names", async () => {
    const world = await ready();
    const held = world.identity.grants.holdings(world.context());
    assert.ok("items" in held);
    const fitting = (descriptor: Parameters<typeof fits>[0]) =>
      held.items.filter((item) => fits(descriptor, item)).map((item) => item.ref.alias);
    assert.deepEqual(fitting(ops.list), ["shared"]);
    assert.deepEqual(fitting(ops.dns), ["main-zone"]);
    assert.deepEqual(fitting(ops.remove), ["api-dev", "jobs-dev"]);
    assert.deepEqual(fitting(ops.createDb), ["new-db"]);
    // It says that it is about one Worker, but it would act on all of them.
    assert.deepEqual(fitting({ ...ops.list, targetKind: "worker" }), []);
  });

  it("ends a grant at its time, on revocation and with its map", async () => {
    const world = await ready();
    const { grants } = world.identity;
    world.load(grant({ revision: 2, issuedAt: at(5), expiresAt: at(10) }));
    assert.equal(why(world), "grant_not_yet_valid");
    world.clock.advance(5000);
    assert.equal(why(world), "held");
    world.clock.advance(4999);
    assert.equal(why(world), "held");
    world.clock.advance(1);
    assert.equal(why(world), "grant_expired");
    assert.equal(grants.revokeGrant(world.context(), "left"), true);
    assert.equal(grants.revokeGrant(world.context(), "left"), false);
    assert.equal(why(world), "grant_revoked");
    assert.throws(() => {
      world.load(grant({ revision: 2 }));
    }, /not newer/);
    world.load(grant({ revision: 3 }));
    assert.equal(why(world), "held");
    grants.revokeMap("alpha", "moved");
    assert.equal(why(world), "no_resource_map");
    assert.equal(why(world, beta), "held");
  });

  it("takes grants only from a trusted signer, unchanged and for that purpose", async () => {
    const world = await ready();
    const { grants } = world.identity;
    const next = grant({ revision: 2 });
    const good = keys.issuer.seal("project-grant", next);
    for (const envelope of [
      keys.stranger.seal("project-grant", next),
      keys.owner.seal("project-grant", next),
      { ...good, payload: { ...next, allowedToolIds: ["other"] } },
      { ...good, keyId: "owner" },
      keys.issuer.seal("change-approval", next),
      keys.issuer.seal("project-grant", grant({ revision: 1, allowedToolIds: [] })),
      keys.issuer.seal("project-grant", { ...next, principalId: "grant-office" }),
    ]) {
      assert.throws(() => {
        grants.loadGrant(envelope);
      }, UntrustedError);
    }
    for (const payload of [
      { ...next, isAdmin: true },
      { ...next, expiresAt: at(-120) },
      { ...next, expiresAt: at(100 * 86_400) },
      { ...next, allowedToolIds: ["*"] },
      { ...next, resourceAliases: [id("alpha www")] },
    ]) {
      const envelope = keys.issuer.seal("project-grant", payload);
      assert.throws(() => {
        grants.loadGrant(envelope);
      }, ShapeError);
    }
    for (const envelope of [{ ...good, note: "trust me" }, { payload: next }, null]) {
      assert.throws(() => {
        grants.loadGrant(envelope);
      }, ShapeError);
    }
  });

  it("gives one principal one role in a project", async () => {
    const world = await ready();
    const other = { environment: "production", resourceAliases: [] } as const;
    assert.throws(() => {
      world.load(grant({ ...other, role: "reviewer" }));
    }, /another role/);
    world.load(grant({ ...other, role: "session" }));
    world.load(grant({ projectKey: "beta", role: "reviewer", resourceAliases: [] }));
  });

  it("refuses a map that names something twice or claims another project's resource", () => {
    const { grants } = new World().identity;
    const load = (map: unknown) => {
      grants.loadMap(keys.issuer.seal("resource-map", map));
    };
    const { alpha, beta: other } = maps;
    const [worker] = alpha.resources;
    const [zone] = alpha.zones;
    const path = [{ name: "script_name", id: "other" }];
    for (const [change, rule] of [
      [{ resources: [worker, { ...worker, path }] }, /alias is used twice/],
      [{ resources: [worker, { ...worker, alias: "again" }] }, /two aliases/],
      [{ zones: [zone, { ...zone, alias: "second" }] }, /ID is used twice/],
      [{ zones: [{ ...zone, accountAlias: "nobody" }] }, /zone has no account/],
      [{ resources: [{ ...worker, scopeAlias: "nobody" }] }, /no owner/],
      [{ resources: [{ ...worker, kind: "zone" }] }, /reserved kind/],
      [{ resources: [{ ...worker, path: [{ name: "zone_id", id: "x" }] }] }, /placeholder/],
      [{ resources: [{ ...worker, path: [{ name: "object_prefixes", id: "x" }] }] }, /placeholder/],
      [{ resources: [{ ...worker, objectPrefixes: ["art/"] }] }, /only a bucket/],
    ] as const) {
      assert.throws(() => {
        load({ ...alpha, ...change });
      }, rule);
    }
    load(alpha);
    assert.throws(() => {
      load({ ...other, resources: [{ ...worker, alias: "mine" }] });
    }, /belongs to another project/);
    assert.throws(() => {
      load({ ...other, accounts: [{ alias: "shared", id: id("account own") }], resources: [] });
    }, /another account elsewhere/);
    load(other);
  });

  it("refuses IDs that could leave their place in an address", () => {
    const { grants } = new World().identity;
    for (const value of [
      ...["..", "a/b", "a%2Fb", "a%2fb", "a?b", "a#b", "a b", "", "a..b", "\u0000", "ａ", "-a"],
      "a\n",
    ]) {
      const map = { ...maps.gamma, accounts: [{ alias: "own", id: value }] };
      const envelope = keys.issuer.seal("resource-map", map);
      assert.throws(
        () => {
          grants.loadMap(envelope);
        },
        ShapeError,
        JSON.stringify(value),
      );
    }
  });

  it("does not take any strange name for a granted one", async () => {
    const world = await ready();
    // A fixed generator, so that a failure can be repeated.
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const parts = ["api-dev", "api", "%2F", "/", "..", "\\", "%", "A", "-", ".", " ", "\u200b"];
    let tried = 0;
    for (let i = 0; i < 2000; i += 1) {
      const alias = Array.from({ length: 1 + pick(4) }, () => parts[pick(parts.length)]).join("");
      if (alias === "api-dev") continue;
      tried += 1;
      assert.ok(!sees(world, ref({ alias })), JSON.stringify(alias));
    }
    assert.ok(tried > 1500);
  });

  it("stops trusting a grant or map that was changed in the file", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const db = new DatabaseSync(path);
      assert.equal(why(world), "held");
      db.exec(
        `UPDATE manifests SET envelope = replace(envelope, '"jobs-dev"', '"api"')
         WHERE subject = 'alpha/model-a/development'`,
      );
      assert.equal(why(world), "grant_not_trusted");
      // Another caller's grant is signed just as well.
      db.exec(
        `UPDATE manifests SET (envelope, digest) = (
           SELECT envelope, digest FROM manifests WHERE subject = 'alpha/ops-a/development'
         ) WHERE subject = 'alpha/model-a/development'`,
      );
      assert.equal(why(world), "grant_not_trusted");
      db.exec("UPDATE manifests SET envelope = '{' WHERE subject = 'beta'");
      assert.equal(why(world, beta), "no_resource_map");
      assert.throws(() => {
        world.identity.grants.loadMap(
          keys.issuer.seal("resource-map", { ...maps.gamma, revision: 2 }),
        );
      }, /cannot be read/);
      db.close();
      world.identity.close();
    });
  });
});

describe("a shared account", () => {
  it("names only what the caller was granted", async () => {
    const world = await ready();
    const { grants } = world.identity;
    const context = world.context();
    const name = (script: string) => grants.aliasOf(context, "worker", "shared", script);
    assert.deepEqual(name("alpha-api-development"), ref());
    for (const script of ["alpha-api-production", "beta-api-development", "beta-only", "new"]) {
      assert.equal(name(script), null);
    }
    assert.equal(grants.aliasOf(context, "worker", "own", "alpha-api-development"), null);
    for (const scope of ["shared", "main-zone"]) {
      assert.equal(grants.aliasOf(context, "zone", scope, id("zone main"))?.alias, "main-zone");
    }
    assert.equal(grants.aliasOf(context, "zone", "own", id("zone main")), null);
    assert.equal(grants.aliasOf(context, "queue", "shared", "alpha-api-development"), null);
    grants.revokeGrant(context, "left");
    assert.equal(name("alpha-api-development"), null);
  });

  it("lets a setting repeat in each zone and a build share its Worker's alias, and nothing else", async () => {
    const world = await ready();
    const { grants } = world.identity;
    const base = { environment: "development", name: null, objectPrefixes: null } as const;
    const thing = (kind: string, alias: string, scopeAlias: string, value: string) => ({
      ...{ ...base, kind, alias, scopeAlias },
      path: [{ name: "thing_id", id: value }],
    });
    const zones = [...maps.alpha.zones, { ...maps.alpha.zones[0], alias: "two", id: id("two") }];
    const good = [
      ...maps.alpha.resources,
      ...["main-zone", "two"].map((zone) => thing("zone_setting", "ssl", zone, "ssl")),
      thing("worker_build", "api-dev", "shared", "build-tag"),
      { ...thing("r2_bucket", "media", "shared", "alpha-media"), objectPrefixes: ["art/", "a/b/"] },
    ];
    let revision = 1;
    const load = (resources: unknown[]) => {
      revision += 1;
      const map = { ...maps.alpha, zones, revision, resources };
      grants.loadMap(keys.issuer.seal("resource-map", map));
    };
    for (const [bad, rule] of [
      [thing("zone_setting", "ssl", "two", "other"), /alias is used twice/],
      [thing("worker_build", "api-dev", "shared", "other"), /alias is used twice/],
      [thing("worker_build", "www", "shared", "other"), /alias is used twice/],
      [thing("queue", "ssl", "shared", "other"), /alias is used twice/],
      [thing("queue", "api-dev", "shared", "other"), /alias is used twice/],
      [thing("zone_setting", "two", "two", "other"), /alias is used twice/],
      ...["art", "/art/", "../", "a//b/", "a b/"].map((folder) => [
        { ...thing("r2_bucket", "more", "shared", "more"), objectPrefixes: [folder] },
        /bad text/,
      ]),
    ] as [object, RegExp][]) {
      assert.throws(() => {
        load([...good, bad]);
      }, rule);
    }
    load(good);
    // One alias, and still only in the zone that was granted.
    world.load(grant({ revision: 2, resourceAliases: ["ssl", "api-dev", "media"] }));
    const { kind: _kind, ...api } = ref();
    assert.deepEqual(grants.granted(world.context(), "zone_setting", null).length, 1);
    assert.deepEqual(grants.granted(world.context(), "worker_build", null), [
      { kind: "worker_build", ...api },
    ]);
    const media = ref({ kind: "r2_bucket", alias: "media" });
    const found = grants.resolve(world.context(), media)?.pathIds;
    assert.equal(found?.["object_prefixes"], "art/ a/b/");
    const lease = await world.identity.broker.acquire(world.context(), ops.settings);
    assert.deepEqual(await lease.scrub("art/ a/b/ of alpha-media"), "art/ a/b/ of [id]");
  });

  it("finds a granted resource by the provider's name, and lists what was granted", async () => {
    const world = await ready();
    const queue = (alias: string, name: string | null, environment = "development") => ({
      ...{ kind: "queue", alias, scopeAlias: "shared", environment, name },
      path: [{ name: "queue_id", id: id(alias) }],
      objectPrefixes: null,
    });
    const resources = [
      ...maps.alpha.resources,
      queue("jobs", "alpha-jobs"),
      queue("jobs-live", "alpha-jobs-live", "production"),
      queue("not-granted", "alpha-hidden"),
      queue("nameless", null),
      queue("twin-a", "alpha-twin"),
      queue("twin-b", "alpha-twin"),
    ];
    const { grants } = world.identity;
    grants.loadMap(keys.issuer.seal("resource-map", { ...maps.alpha, revision: 2, resources }));
    const names = ["jobs", "jobs-live", "nameless", "twin-a", "twin-b", "api-dev"];
    world.load(grant({ revision: 2, resourceAliases: names }));
    const context = world.context();
    const find = (kind: "queue" | "zone" | "worker", scope: string, name: string) =>
      grants.aliasOfName(context, kind, scope, name)?.alias ?? null;
    assert.equal(find("queue", "shared", "alpha-jobs"), "jobs");
    assert.equal(
      find("worker", "shared", "alpha-api-development"),
      "api-dev",
      "ID and name are one",
    );
    for (const scope of ["shared", "main-zone"]) {
      assert.equal(find("zone", scope, "alpha.example"), "main-zone");
    }
    for (const name of ["alpha-jobs-live", "alpha-hidden", "alpha-twin", "nameless", id("jobs")]) {
      assert.equal(find("queue", "shared", name), null, name);
    }
    assert.equal(find("queue", "own", "alpha-jobs"), null);
    const list = (kind: "queue" | "zone", scope: string | null) =>
      grants.granted(context, kind, scope).map((one) => one.alias);
    assert.deepEqual(list("queue", null), ["jobs", "nameless", "twin-a", "twin-b"]);
    assert.deepEqual(list("queue", "main-zone"), []);
    assert.deepEqual(list("zone", "shared"), ["main-zone"]);
    grants.revokeGrant(context, "left");
    assert.deepEqual([list("zone", null), find("queue", "shared", "alpha-jobs")], [[], null]);
  });

  it("does not guess between two resources with one ID", async () => {
    const world = await ready();
    const policy = (alias: string, app: string) => ({
      ...{ kind: "access_policy", alias, scopeAlias: "shared", environment: "development" },
      name: null,
      objectPrefixes: null,
      path: [
        { name: "app_id", id: id(app) },
        { name: "policy_id", id: id("same policy") },
      ],
    });
    const map = { ...maps.alpha, revision: 2, resources: [policy("one", "a"), policy("two", "b")] };
    world.identity.grants.loadMap(keys.issuer.seal("resource-map", map));
    world.load(grant({ revision: 2, resourceAliases: ["one", "two"] }));
    const { grants } = world.identity;
    const found = grants.aliasOf(world.context(), "access_policy", "shared", id("same policy"));
    assert.equal(found, null);
  });

  it("drops a relationship when either end is hidden", async () => {
    const world = await ready();
    const { grants } = world.identity;
    const [mine, jobs, theirs] = [ref(), ref({ alias: "jobs-dev" }), ref({ alias: "beta-only" })];
    const edges = [
      { from: mine, to: jobs },
      { from: mine, to: theirs },
      { from: theirs, to: mine },
    ];
    assert.deepEqual(grants.visibleEdges(world.context(), edges), edges.slice(0, 1));
    grants.revokeGrant(world.context(), "left");
    assert.deepEqual(grants.visibleEdges(world.context(), edges), []);
  });

  it("changes the revision with every new grant or map", async () => {
    const world = await ready();
    const revision = () => world.identity.grants.view(world.context())?.revision;
    const seen = [revision()];
    world.load(grant({ revision: 2, expiresAt: at(9000) }));
    seen.push(revision());
    const map = { ...maps.alpha, revision: 2 };
    world.identity.grants.loadMap(keys.issuer.seal("resource-map", map));
    seen.push(revision());
    assert.equal(new Set(seen).size, 3);
    assert.ok(!seen.includes(undefined));
  });

  it("refuses a context that the host did not make", async () => {
    const world = await ready();
    const { grants, broker } = world.identity;
    const forged = { ...world.context() };
    for (const use of [
      () => grants.resolve(forged, ref()),
      () => grants.view(forged),
      () => grants.aliasOf(forged, "worker", "shared", "alpha-api-development"),
    ]) {
      assert.throws(use, /not made by the host/);
    }
    await assert.rejects(broker.acquire(forged, ops.settings), /not made by the host/);
  });
});
