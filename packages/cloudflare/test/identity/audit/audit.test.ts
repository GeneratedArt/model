import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { ActivityEvent } from "../../../src/core/contracts/index.ts";
import type { ReceiptFilter } from "../../../src/identity/audit/index.ts";
import {
  at,
  configure,
  grant,
  id,
  readSettings,
  ready,
  resume,
  type Wish,
  withFile,
  type World,
} from "../grants/world.ts";

const all: ReceiptFilter = { operationId: null, status: null, from: null, to: null };
const add = (world: World, over: Partial<ActivityEvent> = {}) =>
  world.identity.log.append(world.event(world.context(), readSettings, over));
const filled = async (n = 5, path?: string) => {
  const world = await ready(path === undefined ? {} : { path });
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) ids.push((await add(world)).eventId);
  return { world, log: world.identity.log, ids };
};
const intent = { kind: "intent", status: "pending", finishedAt: null } as const;

describe("activity receipts", () => {
  it("records a change as intent and result, and tells synthetic from observed", async () => {
    const world = await ready();
    const { log } = world.identity;
    await world.run(world.context(), { ...configure, use: world.approve(configure) });
    await add(world, { kind: "decision", status: "denied", errorCode: "policy_denied" });
    await add(world, { evidenceClass: "observed" });
    const got = log.page(world.context(), all, { cursor: null, limit: 100 });
    assert.deepEqual(
      got.data?.receipts.map((r) => [r.kind, r.status]),
      [
        ["intent", "pending"],
        ["result", "ok"],
        ["decision", "denied"],
        ["result", "ok"],
      ],
    );
    assert.equal(got.provenance.evidenceClass, "synthetic", "not all of it was observed");
    const report = log.verify("alpha");
    assert.deepEqual([report.problems, report.byEvidence], [[], { synthetic: 3, observed: 1 }]);
  });

  it("has no field for text, and names the place without the value", async () => {
    const { world, log } = await filled(0);
    for (const bad of [
      { reason: "free text" },
      { providerRequestId: "a b" },
      { errorCode: "Provider said: no" },
      { target: { ...readSettings.target, alias: id("alpha www") } },
      { operationId: "DROP TABLE" },
      { startedAt: "yesterday" },
      { attempt: -1 },
      { projectKey: "a/b" },
    ]) {
      const [value] = Object.values(bad) as unknown[];
      await assert.rejects(add(world, bad as Partial<ActivityEvent>), (error: Error) => {
        assert.match(error.message, /^audit_unavailable: /);
        assert.ok(typeof value !== "string" || !error.message.includes(value));
        return true;
      });
    }
    assert.equal(log.verify("alpha").receipts, 0);
  });

  it("finds a changed, missing, moved or cut receipt", async () => {
    const damage: Record<string, [string, RegExp]> = {
      changed: [
        `UPDATE events SET body = replace(body, '"ok"', '"failed"') WHERE seq = 2`,
        /changed_receipt_at_2/,
      ],
      missing: ["DELETE FROM events WHERE seq = 3", /missing_link_before_4.*broken_link_at_4/],
      renumbered: [
        "DELETE FROM events WHERE seq = 5; UPDATE events SET seq = 9 WHERE seq = 4",
        /missing_link_before_9.*changed_link_at_9/,
      ],
      emptied: ["UPDATE events SET body = NULL WHERE seq = 3", /removed_without_tombstone/],
      unreadable: ["UPDATE events SET body = '{' WHERE seq = 3", /changed_receipt_at_3/],
      relinked: ["UPDATE events SET digest = prior WHERE seq = 5", /changed_link_at_5/],
      swapped: [
        "UPDATE events SET body = (SELECT body FROM events WHERE seq = 1) WHERE seq = 2",
        /changed_receipt_at_2/,
      ],
      moved: ["UPDATE events SET project = 'beta'", /broken_link_at_1/],
      invented: [
        "INSERT INTO changes SELECT id, 'alpha', 'request-9', 'x', 'y', 'z', NULL, NULL FROM events WHERE seq = 1",
        /changes_differ/,
      ],
    };
    await Promise.all(
      Object.entries(damage).map(([name, [sql, problem]]) =>
        withFile(async (path) => {
          const { world, log } = await filled(5, path);
          const db = new DatabaseSync(path);
          db.exec(sql);
          db.close();
          const report = log.verify(name === "moved" ? "beta" : "alpha");
          assert.match(report.problems.join(), problem, name);
          world.identity.close();
        }),
      ),
    );
  });

  it("finds receipts cut off at the end only with a checkpoint kept elsewhere", async () => {
    await withFile(async (path) => {
      const { world, log } = await filled(5, path);
      const kept = log.checkpoint("alpha");
      await add(world);
      assert.deepEqual(log.verify("alpha", kept).problems, []);
      const db = new DatabaseSync(path);
      db.exec("DELETE FROM events WHERE seq > 3");
      db.close();
      assert.deepEqual(log.verify("alpha").problems, []);
      assert.deepEqual(log.verify("alpha", kept).problems, ["checkpoint_not_in_chain"]);
      world.identity.close();
    });
  });

  it("notices when an open change is closed behind its back", async () => {
    await withFile(async (path) => {
      const { world, log } = await filled(1, path);
      const wish: Wish = { ...configure, use: world.approve(configure) };
      await log.append(world.event(world.context(), wish, intent));
      assert.deepEqual(log.verify("alpha").problems, []);
      const db = new DatabaseSync(path);
      for (const sql of ["UPDATE changes SET outcome = 'ok'", "DELETE FROM changes"]) {
        db.exec(sql);
        assert.deepEqual(log.verify("alpha").problems, ["changes_differ"]);
      }
      db.close();
      world.identity.close();
    });
  });

  it("keeps the chain when content is withdrawn, and says so", async () => {
    const { world, log, ids } = await filled(3);
    const [first = "", second = ""] = ids;
    log.withdraw("alpha", second, "retention_ended");
    const report = log.verify("alpha");
    assert.deepEqual([report.problems, report.receipts, report.withdrawn], [[], 4, 1]);
    const page = log.page(world.context(), all, { cursor: null, limit: 100 });
    assert.deepEqual(
      page.data?.receipts.map((r) => r.id),
      [first, ids[2]],
    );
    for (const [project, one] of [
      ["alpha", second],
      ["alpha", "evt_unknown"],
      ["beta", first],
    ] as const) {
      assert.throws(() => {
        log.withdraw(project, one, "again");
      }, /no such receipt/);
    }
  });

  it("does not let a withdrawal hide or reopen a change", async () => {
    const world = await ready();
    const { log } = world.identity;
    const wish: Wish = { ...configure, use: world.approve(configure) };
    const event = (over: Partial<ActivityEvent>) =>
      log.append(world.event(world.context(), wish, over));
    const started = await event(intent);
    const unsure = await event({ status: "unknown", errorCode: "mutation_uncertain" });
    for (const one of [started, unsure]) {
      assert.throws(() => {
        log.withdraw("alpha", one.eventId, "old");
      }, /no known result/);
    }
    const settled = await event({ kind: "reconciliation" });
    for (const one of [settled, started, unsure]) log.withdraw("alpha", one.eventId, "old");
    assert.deepEqual([log.open("alpha"), log.verify("alpha").problems], [[], []]);
  });
});

describe("changes in the log", () => {
  it("refuses receipts that contradict what is known", async () => {
    const world = await ready();
    const { log } = world.identity;
    const wish: Wish = { ...configure, use: world.approve(configure) };
    const event = (over: Partial<ActivityEvent> = {}) =>
      log.append(world.event(world.context(), wish, over));
    await assert.rejects(event(), /no open change/);
    await assert.rejects(event({ kind: "reconciliation" }), /no open change/);
    await assert.rejects(event({ ...intent, status: "ok" }), /does not fit the kind/);
    await assert.rejects(event({ status: "pending" }), /does not fit the kind/);
    await assert.rejects(event({ ...intent, approvalRef: null }), /names its plan/);
    await assert.rejects(event({ ...intent, target: null }), /names its plan/);
    // Refused before anything was tried: there is nothing to settle.
    await event({ status: "denied", errorCode: "policy_denied" });
    await event(intent);
    await assert.rejects(event(intent), /was not written/, "the same intent twice");
    const other = world.event(world.context({ requestId: "request-2" }), wish);
    await assert.rejects(log.append(other), /no open change/, "another request");
    await event({ status: "unknown", errorCode: "mutation_uncertain" });
    assert.equal(log.open("alpha").length, 1);
    await event();
    await assert.rejects(event(), /no open change/);
    const report = log.verify("alpha");
    assert.deepEqual([report.problems, report.receipts], [[], 4], "nothing refused was kept");
  });

  it("sends no change when its intent cannot be written", async () => {
    for (const ignore of [false, true]) {
      const world = await ready();
      world.identity.log.append = () => Promise.reject(new Error("disk full"));
      const wish = { ...configure, use: world.approve(configure) };
      const got = await world.run(world.context(), wish, { ignore });
      assert.deepEqual([got, world.sent], [{ sent: false, reason: "intent_not_written" }, 0]);
    }
  });

  it("finds the open change after a crash between intent and result", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const wish = { ...configure, use: world.approve(configure) };
      world.http.respond = () => Promise.reject(new Error("crash"));
      await assert.rejects(world.run(world.context(), wish));
      const later = resume(world, path);
      const [open] = later.identity.log.open("alpha");
      assert.deepEqual([open?.signed, open?.requestId], [true, "request-1"]);
      const next = { ...configure, use: later.approve(configure) };
      const context = later.context({ requestId: "request-2" });
      const got = await later.run(context, next);
      assert.deepEqual([got, later.sent], [{ sent: false, reason: "change_unsettled" }, 0]);
      later.identity.close();
      world.identity.close();
    });
  });

  it("keeps one chain when two processes write to the same file", async () => {
    await withFile(async (path) => {
      const one = await ready({ path });
      const two = resume(one, path);
      await Promise.all(Array.from({ length: 60 }, (_, i) => add(i % 2 === 0 ? one : two)));
      const report = one.identity.log.verify("alpha");
      assert.deepEqual([report.problems, report.receipts], [[], 60]);
      one.identity.close();
      two.identity.close();
    });
  });
});

describe("listing receipts", () => {
  const list = (
    world: World,
    { over = {}, filter = {}, cursor = null as string | null, limit = 2 } = {},
  ) => world.identity.log.page(world.context(over), { ...all, ...filter }, { cursor, limit });

  it("pages through the caller's own project and environment", async () => {
    const { world } = await filled(4);
    await add(world, { status: "failed", errorCode: "conflict" });
    await add(world, { environment: "production" });
    await add(world, { projectKey: "beta" });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const got = list(world, { cursor });
      assert.ok(got.status === "ok");
      seen.push(...got.data.receipts.map((r) => `${r.projectKey} ${r.environment}`));
      cursor = got.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(seen, Array(5).fill("alpha development"));
    const count = (filter: Partial<ReceiptFilter>) =>
      list(world, { filter, limit: 100 }).data?.receipts.length;
    assert.equal(count({ status: "failed" }), 1);
    assert.equal(count({ operationId: "dns.records.list" }), 0);
    assert.equal(count({ from: at(1) }), 0);
    assert.equal(count({ to: at(1) }), 5);
    assert.ok(!JSON.stringify(list(world)).includes("salt"));
  });

  it("refuses a cursor from another query or an older grant, and a caller without a grant", async () => {
    const { world } = await filled(3);
    const cursor = list(world).nextCursor;
    assert.notEqual(cursor, null);
    const beta = { projectKey: "beta", principalId: "model-b" };
    for (const got of [
      list(world, { over: beta, cursor }),
      list(world, { filter: { status: "ok" }, cursor }),
      list(world, { limit: 1, cursor }),
      list(world, { cursor: `${String(cursor)}A` }),
      list(world, { cursor: "MS4w" }),
    ]) {
      assert.deepEqual([got.data, got.error?.code], [null, "cursor_invalid"]);
    }
    assert.equal(list(world, { limit: 1000 }).error?.code, "invalid_request");
    assert.equal(list(world, { filter: { status: "x" } }).error?.code, "invalid_request");
    const stranger = list(world, { over: { principalId: "model-b" } });
    assert.deepEqual([stranger.status, stranger.error?.reason], ["denied", "no_grant"]);
    world.load(grant({ revision: 2, expiresAt: at(9000) }));
    assert.equal(list(world, { cursor }).error?.code, "cursor_invalid");
    assert.equal(world.sent, 0);
  });
});
