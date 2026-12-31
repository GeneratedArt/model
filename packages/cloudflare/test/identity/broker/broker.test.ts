import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { inspect } from "node:util";
import type { HttpRequest, OperationDescriptor } from "../../../src/core/contracts/index.ts";
import { API_ROOT } from "../../../src/identity/broker/index.ts";
import { readPath } from "../../../src/identity/broker/broker.ts";
import { redact } from "../../../src/identity/broker/redact.ts";
import {
  answer,
  at,
  configure,
  grant,
  id,
  ops,
  readSettings,
  ready,
  Recorder,
  resume,
  token,
  verified,
  withFile,
  type World,
} from "../grants/world.ts";

const read = (world: World, over = {}) => world.run(world.context(over), readSettings);
const never = new AbortController().signal;
const verify = (world: World, name: string, generation = 1, over = {}) =>
  world.identity.broker.verify(world.ops(over), name, generation, never);
const stage = (world: World, generation = 2) => {
  world.vault.set(`alpha-read/${generation}`, token(`alpha-read/${generation}`));
  world.identity.broker.stage("alpha-read", generation);
};

describe("credentials", () => {
  it("uses each project's own token, and a different one for each kind of work", async () => {
    const world = await ready();
    await read(world);
    await read(world, { projectKey: "beta", principalId: "model-b" });
    await world.run(world.context(), { ...configure, use: world.approve(configure) });
    assert.deepEqual(
      world.http.requests.map((r) => r.headers["authorization"]),
      ["alpha-read/1", "beta-read/1", "alpha-dev/1"].map((name) => `Bearer ${token(name)}`),
    );
  });

  it("never signs without exactly one active, checked token that fits", async () => {
    const cases: Record<string, (world: World) => unknown> = {
      no_credential: (w) => {
        w.identity.broker.revoke("alpha-read");
      },
      credential_ambiguous: (w) => w.credential("alpha-read-two"),
      credential_not_verified: (w) => {
        w.clock.advance(15 * 60_000 + 1);
      },
      credential_changed: (w) => w.vault.set("alpha-read/1", token("swapped")),
      vault_fault: (w) => {
        w.vault.clear();
      },
      credential_lacks_permission: async (w) => {
        w.identity.broker.revoke("alpha-read");
        await w.credential("alpha-dns", "read", { permissions: ["DNS Read"] });
      },
    };
    for (const [reason, change] of Object.entries(cases)) {
      const world = await ready();
      await change(world);
      world.http.requests.length = 0;
      assert.deepEqual(await read(world, { deadline: at(3600) }), { sent: false, reason });
      assert.equal(world.sent, 0, reason);
    }
  });

  it("does not lend one account's or environment's token to another", async () => {
    for (const over of [{ accountAlias: "own" }, { environment: "production" }]) {
      const world = await ready();
      world.identity.broker.revoke("alpha-read");
      world.identity.broker.register({
        ...{ alias: "other", projectKey: "alpha", environment: "development" },
        ...{ accountAlias: "shared", use: "read", tokenType: "account" },
        permissions: ["Workers Scripts Read"],
        ...over,
      });
      assert.deepEqual(await read(world), { sent: false, reason: "no_credential" });
    }
  });

  it("does not use a token before an operator checked and activated it", async () => {
    const world = await ready();
    const { broker } = world.identity;
    stage(world);
    assert.throws(() => {
      broker.activate("alpha-read", 2);
    }, /not verified/);
    assert.throws(() => {
      broker.stage("alpha-read", 2);
    }, /not newer/);
    await read(world);
    assert.equal(
      world.http.requests[0]?.headers["authorization"],
      `Bearer ${token("alpha-read/1")}`,
    );
  });

  it("accepts only an active token inside its own dates, checked at the right place", async () => {
    for (const [respond, state, reason] of [
      [() => verified(), "verified", undefined],
      [() => verified({ not_before: at(-9), expires_on: at(9) }), "verified", undefined],
      [() => verified({ not_before: "2026-12-01T13:00:00+01:00" }), "verified", undefined],
      [() => verified({ status: "disabled" }), "refused", "token_not_active"],
      [() => verified({ not_before: at(9) }), "refused", "token_not_yet_valid"],
      [() => verified({ expires_on: at(0) }), "refused", "token_expired"],
      [() => verified({ expires_on: "soon" }), "unknown", "verification_unreadable"],
      [() => answer({ success: true, result: {} }), "unknown", "verification_unreadable"],
      [() => answer(null, 500), "unknown", "verification_unreadable"],
      [() => answer(null, 401), "refused", "token_not_active"],
      [() => answer("<html>"), "unknown", "verification_unreadable"],
      [
        () =>
          answer(
            `${JSON.stringify({ success: true, result: { status: "active" } })}${" ".repeat(70_000)}`,
          ),
        "unknown",
        "verification_unreadable",
      ],
      [
        () => answer({ success: false, result: { status: "active" } }),
        "refused",
        "token_not_active",
      ],
    ] as const) {
      const world = await ready();
      stage(world);
      world.http.respond = () => Promise.resolve(respond());
      const got = await verify(world, "alpha-read", 2);
      assert.deepEqual([got.state, got.reasons[0]], [state, reason]);
      assert.ok(!JSON.stringify(got).includes(id("token id")));
      assert.deepEqual(
        world.http.requests.map((r) => r.url),
        [`${API_ROOT}/accounts/${id("account shared")}/tokens/verify`],
      );
      if (state === "verified") continue;
      assert.throws(() => {
        world.identity.broker.activate("alpha-read", 2);
      }, /not verified/);
    }
  });

  it("checks a user token at the user's address", async () => {
    const world = await ready();
    await world.credential("person", "read", { tokenType: "user" });
    assert.deepEqual(
      world.http.requests.map((r) => r.url),
      [`${API_ROOT}/user/tokens/verify`],
    );
  });

  it("lets only this project's operator start a check", async () => {
    const world = await ready();
    const { broker } = world.identity;
    const asked = [
      [await broker.verify(world.context(), "alpha-read", 1, never), "role_not_allowed"],
      [await verify(world, "beta-read"), "unknown_credential"],
      [await verify(world, "gamma-read"), "unknown_credential"],
      [await verify(world, "nobody"), "unknown_credential"],
      [await verify(world, "alpha-read", 9), "unknown_credential"],
      [await verify(world, "alpha-read", 1, { principalId: "nobody" }), "no_grant"],
    ] as const;
    for (const [got, reason] of asked) {
      assert.deepEqual(got, { state: "refused", reasons: [reason] });
    }
    assert.equal(world.sent, 0);
  });

  it("refuses a provider that is not a fixture", async () => {
    class Live extends Recorder {
      override readonly synthetic = false;
    }
    await assert.rejects(ready({ http: new Live() }), /live_not_enabled/);
    // Not even with a token that was checked before.
    await withFile(async (path) => {
      const world = await ready({ path });
      const live = resume(world, path, new Live());
      await assert.rejects(live.identity.broker.acquire(live.context(), ops.settings), /live_not/);
      live.identity.close();
      world.identity.close();
    });
  });

  it("stays unknown when the check gets no answer in time", async () => {
    const world = await ready();
    const stop = new AbortController();
    world.http.respond = () => {
      stop.abort();
      return new Promise(() => undefined);
    };
    const got = await world.identity.broker.verify(world.ops(), "alpha-read", 1, stop.signal);
    assert.deepEqual(got, { state: "unknown", reasons: ["verification_no_answer"] });
    // An unknown answer does not end a token that was fine a moment ago.
    world.http.respond = new Recorder().respond;
    assert.equal((await read(world)).sent, true);
  });

  it("does not let a late answer revive a token that a newer check found disabled", async () => {
    const world = await ready();
    const { respond } = new Recorder();
    let late: () => void = () => undefined;
    world.http.respond = async (request, signal) => {
      await new Promise<void>((resolve) => (late = resolve));
      return respond(request, signal);
    };
    const first = verify(world, "alpha-read");
    while (world.sent < 1) await new Promise((resolve) => setImmediate(resolve));
    world.http.respond = () => Promise.resolve(verified({ status: "disabled" }));
    assert.equal((await verify(world, "alpha-read")).state, "refused");
    late();
    assert.deepEqual(await first, { state: "unknown", reasons: ["newer_check_started"] });
    assert.deepEqual(await read(world), { sent: false, reason: "credential_not_verified" });
  });

  it("stops using a token as soon as a later check fails", async () => {
    const world = await ready();
    world.http.respond = () => Promise.resolve(verified({ status: "disabled" }));
    const lease = await world.identity.broker.acquire(world.context(), ops.settings);
    assert.equal((await verify(world, "alpha-read")).state, "refused");
    assert.ok(lease.revoked.aborted);
    assert.deepEqual(await read(world), { sent: false, reason: "credential_not_verified" });
  });
});

describe("rotation and revocation", () => {
  it("moves one project to its new token and leaves the others alone", async () => {
    const world = await ready();
    const mine = await world.identity.broker.acquire(world.context(), ops.settings);
    const other = { projectKey: "beta", principalId: "model-b" };
    const theirs = await world.identity.broker.acquire(world.context(other), ops.settings);
    await world.credential("alpha-read", "read", {}, 2);
    assert.deepEqual([mine.revoked.aborted, theirs.revoked.aborted], [true, false]);
    world.http.requests.length = 0;
    await read(world);
    await read(world, other);
    assert.deepEqual(
      world.http.requests.map((r) => r.headers["authorization"]),
      [`Bearer ${token("alpha-read/2")}`, `Bearer ${token("beta-read/1")}`],
    );
    assert.deepEqual((await verify(world, "alpha-read", 1)).reasons, ["generation_retired"]);
    assert.throws(() => {
      world.identity.broker.activate("alpha-read", 1);
    }, /not verified/);
  });

  it("signs nothing when another process rotates while the vault is being read", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const other = resume(world, path);
      const direct = world.vaultRead;
      world.vaultRead = async (key) => {
        const secret = await direct(key);
        await other.credential("alpha-read", "read", {}, 2);
        return secret;
      };
      assert.deepEqual(await read(world), { sent: false, reason: "credential_rotated" });
      assert.equal(world.sent, 0);
      other.identity.close();
      world.identity.close();
    });
  });

  it("signs nothing when access changes while the vault is being read", async () => {
    const cases: Record<string, (world: World) => unknown> = {
      credential_rotated: (w) => w.credential("alpha-read", "read", {}, 2),
      no_credential: (w) => {
        w.identity.broker.revoke("alpha-read");
      },
      grant_revoked: (w) => w.identity.grants.revokeGrant(w.context(), "left"),
      not_granted: (w) => {
        w.load(grant({ revision: 2, resourceAliases: [] }));
      },
      operation_not_granted: (w) => {
        w.load(grant({ revision: 2, allowedOperationIds: [] }));
      },
      credential_not_verified: (w) => {
        w.clock.advance(16 * 60_000);
      },
    };
    for (const [reason, change] of Object.entries(cases)) {
      const world = await ready();
      const direct = world.vaultRead;
      let sent = 0;
      world.vaultRead = async (key) => {
        world.vaultRead = direct;
        const secret = await direct(key);
        await change(world);
        sent = world.sent;
        return secret;
      };
      assert.deepEqual(await read(world, { deadline: at(3600) }), { sent: false, reason });
      assert.equal(world.sent, sent, reason);
    }
  });

  it("stops a running call when its credential or grant ends", async () => {
    for (const end of [
      (w: World) => {
        w.identity.broker.revoke("alpha-read");
      },
      (w: World) => w.identity.grants.revokeGrant(w.context(), "left"),
      (w: World) => w.identity.grants.revokeMap("alpha", "moved"),
    ]) {
      const world = await ready();
      const lease = await world.identity.broker.acquire(world.context(), ops.settings);
      assert.ok(!lease.revoked.aborted);
      end(world);
      assert.ok(lease.revoked.aborted);
      const request = { method: "GET", url: "", headers: {}, body: null } as const;
      await assert.rejects(lease.sign(request, null));
    }
  });

  it("gives up when the vault does not answer", async () => {
    const world = await ready();
    world.vaultRead = () => new Promise(() => undefined);
    const got = await world.clock.drive(read(world));
    assert.deepEqual([got, world.sent], [{ sent: false, reason: "vault_fault" }, 0]);
    assert.equal(world.clock.pending, 0);
  });
});

describe("what gets signed", () => {
  const url = `${API_ROOT}/accounts/${id("account shared")}/workers/scripts/alpha-api-development/settings`;
  const good: HttpRequest = { method: "GET", url, headers: {}, body: null };
  const other = (from: string, to: string) => ({ url: url.replace(from, to) });

  it("is only a request for something this caller was granted", async () => {
    const world = await ready();
    const lease = await world.identity.broker.acquire(world.context(), ops.settings);
    assert.deepEqual(Object.keys(await lease.sign(good, null)), ["authorization"]);
    for (const change of [
      other("alpha-api-development", "beta-api-development"),
      other("alpha-api-development", "alpha-api-production"),
      other("alpha-api-development", "unmapped"),
      other(id("account shared"), id("account own")),
      other("api.cloudflare.com", "api.cloudflare.com.example.test"),
      // As long as the right one.
      other("api.cloudflare.com", "api.cloudflare.org"),
      other("https:", "http:"),
      other("https://", "https://user@"),
      other("/settings", ""),
      other("/settings", "/settings/"),
      other("/settings", "/content"),
      other("/settings", "/settings#x"),
      other("/settings", "/settings?a=1#x"),
      other("/settings", "/settings?a=1?b=2"),
      other("/scripts/", "/scripts/../scripts/"),
      other("alpha-api-development", "alpha-api-development%2F.."),
      other("alpha-api-development", "Alpha-api-development"),
      { method: "PATCH" },
      { method: "DELETE" },
      { body: "{}" },
      { headers: { authorization: "Bearer other" } },
      { headers: { Cookie: "a=b" } },
      { headers: { "X-Auth-Key": "other" } },
      { headers: { host: "example.test" } },
      { headers: { accept: "application/json", Accept: "text/html" } },
      { url: `${url}?a=1` },
    ] as Partial<HttpRequest>[]) {
      await assert.rejects(
        lease.sign({ ...good, ...change }, null),
        /policy_denied/,
        inspect(change),
      );
    }
  });

  it("does not trust the descriptor that a caller hands over", async () => {
    const world = await ready();
    const { broker } = world.identity;
    const { settings, remove } = ops;
    for (const change of [
      // A deletion that calls itself a read, and variations on it.
      { ...remove, risk: "READ" },
      { ...settings, method: "DELETE", path: remove.path },
      { ...settings, path: "/accounts/{account_id}/workers/scripts/{script_name}/secrets" },
      { ...settings, id: "workers.other.get" },
      { ...settings, permissionCandidates: ["Workers Scripts Read", "Anything"] },
    ] as OperationDescriptor[]) {
      const path = (change.path ?? "")
        .replace("{account_id}", id("account shared"))
        .replace("{script_name}", "alpha-api-development");
      const request = { ...good, method: change.method ?? "GET", url: `${API_ROOT}${path}` };
      const ask = async () => (await broker.acquire(world.context(), change)).sign(request, null);
      await assert.rejects(ask, /policy_denied|credential_lacks_permission/);
    }
  });

  it("is a copy that the caller cannot change afterwards", async () => {
    const world = await ready();
    const lease = await world.identity.broker.acquire(world.context(), ops.settings);
    const request = { ...good };
    const direct = world.vaultRead;
    world.vaultRead = (key) => {
      request.url = other("alpha", "beta").url;
      return direct(key);
    };
    await lease.sign(request, null);
    assert.ok(request.url.includes("beta"));
  });

  it("does not sign object storage requests, which need another kind of key", async () => {
    const world = await ready();
    const { broker } = world.identity;
    const lease = await broker.acquire(world.context(), { ...ops.settings, transport: "s3" });
    await assert.rejects(lease.sign(good, null), /transport_not_supported/);
    // Nor a change in GraphQL, whatever it says.
    const other = await broker.acquire(world.context(), { ...ops.update, transport: "graphql" });
    await assert.rejects(other.sign({ ...good, method: "PATCH" }, null), /transport_not_supported/);
  });

  it("reads placeholders only from an address of the right form", () => {
    const template = "/accounts/{account_id}/x/{one_id}";
    assert.deepEqual(
      [...(readPath(template, `${API_ROOT}/accounts/a1/x/b.c`) ?? [])],
      [
        ["account_id", "a1"],
        ["one_id", "b.c"],
      ],
    );
    for (const address of [
      "/accounts/a1/x/",
      "/accounts/a1/x/b/c",
      "/accounts/a1/x/..",
      "/zones",
    ]) {
      assert.equal(readPath(template, `${API_ROOT}${address}`), null, address);
    }
    assert.equal(readPath("https://example.test/{one_id}", `${API_ROOT}/x`), null);
  });
});

describe("tokens stay in the broker", () => {
  it("shows no token anywhere, whatever goes wrong", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const secret = token("alpha-read/1");
      const { broker, grants, policy, log, approvals } = world.identity;
      const lease = await broker.acquire(world.context(), ops.settings);
      const out: unknown[] = [lease, broker, grants, policy, log, approvals];
      const forms = [
        ...[secret, encodeURIComponent(secret), `${secret.slice(0, 20)} ${secret.slice(20)}`],
        ...(["base64", "hex"] as const).map((as) => Buffer.from(secret).toString(as)),
        Buffer.from(secret).toString("hex").toUpperCase(),
        ...["Bearer ", "a", "ab", "abc"].map((before) =>
          Buffer.from(`${before}${secret} and more`).toString("base64"),
        ),
        ...[1, 2].map((times) => {
          let text = secret;
          for (let i = 0; i < times; i += 1) {
            text = text.replace(/[^]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
          }
          return text;
        }),
      ];
      const [start, end] = [secret.slice(0, 20), secret.slice(20)];
      for (const split of [[start, end], { a: start, b: end }, { [start]: 1, [end]: 2 }]) {
        await assert.rejects(lease.scrub(split), /credential/);
      }
      for (const form of forms) {
        await assert.rejects(lease.scrub({ note: `seen ${form}` }), /credential/);
      }
      for (const fault of [
        () => Promise.reject(new Error(secret)),
        () => {
          throw new Error(secret);
        },
      ]) {
        world.http.respond = fault;
        out.push(await verify(world, "alpha-read"));
        const direct = world.vaultRead;
        world.vaultRead = fault;
        out.push(await read(world), await verify(world, "alpha-read"));
        out.push(await lease.scrub("x").catch((error: unknown) => error));
        world.vaultRead = direct;
      }
      const shown = inspect(out, { depth: 12, showHidden: true });
      for (const text of [...forms, id("account shared")]) assert.ok(!shown.includes(text));
      world.identity.close();
      assert.ok(!readFileSync(path).includes(secret));
    });
  });

  it("replaces IDs, addresses and other credentials in what a provider wrote", async () => {
    const world = await ready();
    const lease = await world.identity.broker.acquire(world.context(), ops.settings);
    const cfToken = ["cfat", id("other token")].join("_");
    const note = [
      `zone ${id("some zone")} of a.person@example.test, Bearer abc.def ${cfToken}`,
      `in ${id("account shared")} by alpha-api-development`,
    ].join(" ");
    assert.deepEqual(await lease.scrub({ note }), {
      note: "zone [redacted] of [redacted], [redacted] [redacted] in [id] by [id]",
    });
  });

  it("cleans names as well as values, and refuses output it cannot check", () => {
    const known = { secrets: ["s3cr3t-value"], ids: ["prov-1"] };
    assert.deepEqual(redact({ "of prov-1": ["prov-1", 1, null, true] }, known), {
      "of [id]": ["[id]", 1, null, true],
    });
    assert.throws(() => redact({ "s3cr3t-value": 1 }, known), /credential/);
    assert.throws(
      () =>
        redact(
          Array.from({ length: 10_001 }, () => 1),
          known,
        ),
      /too large/,
    );
    assert.equal(redact("x".repeat(3000), known), `${"x".repeat(2000)}[cut]`);
  });
});

describe("permission audit", () => {
  const seen = (permissions: string[]) => ({ permissions, observedAt: at(0) });

  it("compares approved with reported permissions, and unknown is not a pass", async () => {
    const world = await ready();
    const audit = (reported: Parameters<World["identity"]["broker"]["auditPermissions"]>[2]) =>
      world.identity.broker.auditPermissions(world.context(), "alpha-read", reported);
    const got = audit(seen(["DNS Read", "DNS Write"]));
    assert.deepEqual(
      [got.state, got.missing, got.excess],
      ["differs", ["Workers Scripts Read"], ["DNS Write"]],
    );
    assert.equal(audit(seen(["DNS Read", "Workers Scripts Read"])).state, "matches");
    assert.equal(audit(null).state, "unknown");
    assert.equal(world.sent, 0);
  });

  it("says nothing about a credential of another project or environment", async () => {
    const world = await ready();
    const { broker } = world.identity;
    await world.credential("beta-prod", "high", { projectKey: "beta" });
    const nothing = { reported: [], missing: [], excess: [], observedAt: null };
    for (const [context, name] of [
      [world.context(), "beta-read"],
      [world.context(), "nobody"],
      [world.context({ principalId: "nobody" }), "alpha-read"],
    ] as const) {
      const got = broker.auditPermissions(context, name, seen(["DNS Read"]));
      assert.deepEqual(got, { state: "denied", ...nothing });
    }
    world.load(grant({ environment: "production" }));
    const elsewhere = world.context({ environment: "production" });
    assert.equal(broker.auditPermissions(elsewhere, "alpha-read", seen([])).state, "denied");
  });
});

it("a still-allowed renewed grant requires a fresh credential lease and a revoked credential cannot be audited as current", async () => {
  const world = await ready();
  const context = world.context();
  const { broker } = world.identity;
  const lease = await broker.acquire(context, ops.settings);
  world.load(grant({ revision: 2, expiresAt: at(9000) }));
  assert.equal(lease.revoked.aborted, true);
  const target = world.identity.grants.resolve(context, readSettings.target);
  assert.ok(target);
  await assert.rejects(
    lease.sign(world.request(readSettings, target.pathIds), null),
    /grant_changed/,
  );
  assert.equal((await read(world)).sent, true);
  broker.revoke("alpha-read");
  assert.equal(
    broker.auditPermissions(context, "alpha-read", {
      permissions: ["DNS Read", "Workers Scripts Read"],
      observedAt: at(0),
    }).state,
    "denied",
  );
});
