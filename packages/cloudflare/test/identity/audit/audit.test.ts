import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { describe, it } from "node:test";
import { canonicalize, structuredDigest } from "@generatedart/contracts";
import type { ActivityEvent } from "../../../src/core/contracts/index.ts";
import type { ReceiptFilter, UnsentChange } from "../../../src/identity/audit/index.ts";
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
/** Stores an intent and signs its request, without sending anything. */
const begin = async (world: World, wish: Wish, context = world.context()) => {
  const { log } = world.identity;
  const { eventId } = await log.append(world.event(context, wish, intent));
  assert.ok(log.sign(eventId));
  return eventId;
};
const reading = { kind: "reconciliation", status: "ok" } as const;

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
    assert.deepEqual([report.problems, report.byEvidence], [[], { synthetic: 4, observed: 1 }]);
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
        "INSERT INTO changes SELECT id, 'alpha', 'request-9', 'p', 'x', 'y', 'z', NULL, NULL, NULL FROM events WHERE seq = 1",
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

  it("finds any edit to a change, also after an unrelated withdrawal", async () => {
    const edits = [
      ...["outcome = 'failed'", "outcome = NULL", "signedAt = NULL"],
      ...["approvalRef = 'apr_other'", "target = 'other'", "operationId = 'other.op'"],
      ...["requestId = 'request-9'", "principalId = 'ops-a'", "beforeDigest = 'x'"],
    ];
    await withFile(async (path) => {
      const { world, log, ids } = await filled(1, path);
      const context = world.context({ requestId: "request-2" });
      await world.run(context, { ...configure, use: world.approve(configure) });
      log.withdraw("alpha", ids[0] ?? "", "old");
      assert.deepEqual(log.verify("alpha").problems, []);
      const db = new DatabaseSync(path);
      const row = db.prepare("SELECT * FROM changes").get() as Record<string, string>;
      const all = Object.keys(row);
      const restore = db.prepare(`UPDATE changes SET ${all.map((c) => `${c} = ?`).join()}`);
      for (const edit of edits) {
        db.exec(`UPDATE changes SET ${edit}`);
        assert.deepEqual(log.verify("alpha").problems, ["changes_differ"], edit);
        restore.run(...Object.values(row));
        assert.deepEqual(log.verify("alpha").problems, [], "put back");
      }
      db.close();
      world.identity.close();
    });
  });

  it("finds a second value under one name, which would hide a receipt from the list", async () => {
    await withFile(async (path) => {
      const { world, log } = await filled(2, path);
      const db = new DatabaseSync(path);
      const start = `'{"environment":"production",'`;
      db.exec(`UPDATE events SET body = ${start} || substr(body, 2) WHERE seq = 1`);
      db.close();
      assert.deepEqual(log.verify("alpha").problems, ["changed_receipt_at_1"]);
      world.identity.close();
    });
  });

  it("raises no alarm while another process writes", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const code = `
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA busy_timeout = 5000");
        const last = db.prepare("SELECT * FROM events ORDER BY seq DESC LIMIT 1").get();
        const back = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)");
        const pause = new Int32Array(new SharedArrayBuffer(4));
        // Before and after the result was written. Both are sound, and a mix of them is not.
        for (;;) {
          db.exec("BEGIN IMMEDIATE; UPDATE changes SET outcome = NULL");
          db.exec("DELETE FROM events WHERE seq = " + last.seq + "; COMMIT");
          Atomics.wait(pause, 0, 0, 1);
          db.exec("BEGIN IMMEDIATE; UPDATE changes SET outcome = 'ok'");
          back.run(...Object.values(last));
          db.exec("COMMIT");
          Atomics.wait(pause, 0, 0, 1);
          process.stdout.write(".");
        }`;
      await world.run(world.context(), { ...configure, use: world.approve(configure) });
      const other = spawn(process.execPath, ["-e", code, path], { stdio: ["ignore", "pipe", 2] });
      const ended = once(other, "exit");
      await once(other.stdout as Readable, "data");
      const problems = new Set<string>();
      for (let i = 0; i < 300; i += 1) {
        for (const one of world.identity.log.verify("alpha").problems) problems.add(one);
      }
      assert.equal(other.exitCode, null, "it was writing all the time");
      other.kill();
      await ended;
      assert.deepEqual([...problems], []);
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
    const started = await begin(world, wish);
    const unsure = await event({ status: "unknown", errorCode: "mutation_uncertain" });
    const settled = await event({ kind: "reconciliation" });
    for (const one of [started, unsure.eventId, settled.eventId]) {
      assert.throws(() => {
        log.withdraw("alpha", one, "old");
      }, /belongs to a change/);
    }
    assert.deepEqual([log.open("alpha"), log.verify("alpha").problems], [[], []]);
  });
});

describe("the version of an operation in a receipt", () => {
  const other = `sha256:${"3".repeat(64)}` as const;
  /** Stores an event as a program did that did not know these fields. The log cannot any more. */
  const appendOld = async (world: World, path: string, event: ActivityEvent) => {
    const { eventId } = await world.identity.log.append(event);
    const db = new DatabaseSync(path);
    const row = db.prepare("SELECT * FROM events WHERE id = ?").get(eventId) ?? {};
    const { operationVersion, manifestDigest, ...rest } = JSON.parse(String(row["body"])) as Record<
      string,
      unknown
    >;
    assert.ok(operationVersion !== undefined && manifestDigest !== undefined);
    const body = { ...rest, schema: "activity-receipt/1" };
    const bodyDigest = structuredDigest("cloudflare-activity-body/v1", body);
    const linked = [row["project"], row["seq"], row["prior"], bodyDigest];
    const digest = structuredDigest("cloudflare-activity-link/v1", linked);
    db.prepare("UPDATE events SET body = ?, bodyDigest = ?, digest = ? WHERE id = ?").run(
      ...[canonicalize(body), bodyDigest, digest, eventId],
    );
    db.close();
    return eventId;
  };
  const shown = (world: World) =>
    world.identity.log
      .page(world.context(), all, { cursor: null, limit: 100 })
      .data?.receipts.map((r) => [r.kind, r.operationVersion, r.manifestDigest]);

  it("is kept with its manifest, and is unknown where nobody named it", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const { log } = world.identity;
      const event = world.event(world.context(), readSettings);
      await appendOld(world, path, event);
      await log.append({ ...event, operationVersion: 7, manifestDigest: other });
      await log.append({ ...event, operationVersion: 2, manifestDigest: null });
      assert.deepEqual(shown(world), [
        ["result", "unknown", "unknown"],
        ["result", 7, other],
        ["result", 2, null],
      ]);
      assert.deepEqual(log.verify("alpha").problems, []);
    });
  });

  it("is refused when missing, in halves or in another form", async () => {
    const world = await ready();
    const { log } = world.identity;
    const full = world.event(world.context(), readSettings);
    const { operationVersion: _v, manifestDigest: _m, ...event } = full;
    for (const part of [
      {},
      { schema: "activity-receipt/1" },
      { operationVersion: 1 },
      { manifestDigest: other },
      { manifestDigest: null },
      { operationVersion: undefined, manifestDigest: undefined },
      { operationVersion: 0, manifestDigest: other },
      { operationVersion: 1.5, manifestDigest: other },
      { operationVersion: 1, manifestDigest: "latest" },
      { operationVersion: 1, manifestDigest: other, schema: "activity-receipt/1" },
    ]) {
      await assert.rejects(log.append({ ...event, ...part } as never), JSON.stringify(part));
    }
    assert.equal(log.verify("alpha").receipts, 0);
  });

  it("does not matter for which change a receipt is about, in one chain or after a restart", async () => {
    await withFile(async (path) => {
      const world = await ready({ path });
      const use = world.approve(configure);
      const wish: Wish = { ...configure, use };
      const context = world.context();
      await world.identity.policy.consume(context, use);
      const eventId = await appendOld(world, path, world.event(context, wish, intent));
      assert.ok(world.identity.log.sign(eventId));
      // The program was replaced, and with it the manifest.
      const next = resume(world, path);
      const { log } = next.identity;
      const found = { ...reading, operationVersion: 2, manifestDigest: other } as const;
      await log.append(next.event(next.ops(), wish, found));
      assert.deepEqual([log.open("alpha"), log.verify("alpha").problems], [[], []]);
      assert.deepEqual(shown(next), [
        ["intent", "unknown", "unknown"],
        ["reconciliation", 2, other],
      ]);
      // Somebody edits the file and gives the old receipt a version.
      const db = new DatabaseSync(path);
      db.exec("UPDATE events SET body = replace(body, 'activity-receipt/1', 'activity-receipt/2')");
      db.close();
      assert.deepEqual(log.verify("alpha").problems.slice(0, 1), ["changed_receipt_at_1"]);
      const page = log.page(next.context(), all, { cursor: null, limit: 10 });
      assert.deepEqual([page.data, page.error?.code], [null, "audit_unavailable"]);
    });
  });

  it("is that of the intent when a step is closed as never sent, or its receipt withdrawn", async () => {
    for (const isOld of [false, true]) {
      await withFile(async (path) => {
        const world = await ready({ path });
        const store = async (event: ActivityEvent) =>
          isOld ? appendOld(world, path, event) : (await world.identity.log.append(event)).eventId;
        const { log, policy } = world.identity;
        const use = world.approve(configure);
        await policy.consume(world.context(), use);
        const event = world.event(world.context(), { ...configure, use }, intent);
        await store(event);
        const closed = await log.closeUnsent({
          ...{ context: world.ops(), approvalRef: use.approvalRef, beforeDigest: null },
          ...{ planDigest: use.binding.planDigest, operationId: configure.descriptor.id },
          target: configure.target,
        });
        assert.equal(closed, true);
        const [first, last] = shown(world) ?? [];
        assert.deepEqual(last, ["reconciliation", ...(first ?? []).slice(1)]);
        assert.equal(first?.[1], isOld ? "unknown" : 1);
        const lone = world.event(world.context({ requestId: "request-9" }), readSettings);
        const eventId = await store(lone);
        log.withdraw("alpha", eventId, "asked_to");
        const { problems, withdrawn } = log.verify("alpha");
        assert.deepEqual([problems, withdrawn], [[], 1]);
      });
    }
  });
});

describe("a step whose sender was interrupted", () => {
  const start = `sha256:${"1".repeat(64)}` as const;
  const other = `sha256:${"2".repeat(64)}` as const;
  const prepare = async (path?: string) => {
    const world = await ready(path === undefined ? {} : { path });
    const { log } = world.identity;
    const use = world.approve([configure, configure]);
    const wish: Wish = { ...configure, use };
    await world.identity.policy.consume(world.context(), use);
    const store = (beforeDigest: ActivityEvent["beforeDigest"] = start) =>
      log.append(world.event(world.context(), wish, { ...intent, beforeDigest }));
    const close = (over: Partial<UnsentChange> = {}) =>
      log.closeUnsent({
        ...{ context: world.ops(), approvalRef: use.approvalRef },
        ...{ planDigest: use.binding.planDigest, operationId: configure.descriptor.id },
        ...{ target: configure.target, beforeDigest: start, ...over },
      });
    return { world, log, wish, store, close };
  };

  it("is closed for good if nothing was signed", async () => {
    const { world, log, store, close } = await prepare();
    const { eventId } = await store();
    assert.equal(await close(), true);
    assert.deepEqual(log.open("alpha"), []);
    assert.equal(log.sign(eventId), false, "too late");
    assert.equal(await close(), true, "again");
    const { problems, receipts } = log.verify("alpha");
    assert.deepEqual([problems, receipts], [[], 3], "an intent, a mark and a reading");
    const again = { ...configure, use: world.approve(configure) };
    const context = world.context({ requestId: "request-2" });
    assert.equal((await world.run(context, again)).sent, true, "the target is free");
  });

  it("takes no intent that arrives after it was closed", async () => {
    await withFile(async (path) => {
      const { world, log, wish, close } = await prepare(path);
      assert.equal(await close(), true, "no intent arrived");
      // The first process slept, and its clock is behind. It wakes and goes on where it stopped.
      const first = resume(world, path);
      const late = (beforeDigest: ActivityEvent["beforeDigest"]) =>
        first.identity.log.append(first.event(first.context(), wish, { ...intent, beforeDigest }));
      for (const beforeDigest of [start, null]) {
        await assert.rejects(late(beforeDigest), /closed as never sent/);
      }
      const sent = await first.run(first.context(), wish, { ignore: true, consume: false });
      assert.equal(sent.sent, false);
      assert.deepEqual([first.sent, log.open("alpha")], [0, []]);
      assert.equal(await close(), true, "again");
      assert.deepEqual([log.verify("alpha").problems, log.verify("alpha").receipts], [[], 1]);
      // Other steps are not meant: another target, another operation, or another start.
      const jobs = { ...configure.target, alias: "jobs-dev" };
      for (const over of [
        { target: jobs, beforeDigest: start },
        { operationId: "workers.scripts.delete", beforeDigest: start },
        { beforeDigest: other },
      ]) {
        const event = world.event(world.context(), wish, { ...intent, ...over });
        await log.append(event);
        assert.equal(log.open("alpha").length, 1);
        const done = { kind: "reconciliation", status: "failed", errorCode: "conflict" } as const;
        await log.append({ ...event, ...done });
        assert.equal(log.open("alpha").length, 0);
      }
      const page = log.page(world.context(), all, { cursor: null, limit: 10 });
      assert.equal(page.data?.receipts.length, 6, "a mark is no receipt");
      first.identity.close();
      world.identity.close();
    });
  });

  it("is not closed once a request was signed, however that ended", async () => {
    const { world, log, wish, store, close } = await prepare();
    assert.ok(log.sign((await store()).eventId));
    assert.equal(await close(), false);
    assert.equal(log.open("alpha").length, 1);
    await log.append(world.event(world.context(), wish, { beforeDigest: start }));
    assert.equal(await close(), false);
    // The second step on the same target began from another state.
    await store(other);
    await assert.rejects(close({ beforeDigest: null }), /cannot be told apart/);
    assert.equal(log.open("alpha").length, 1);
    assert.equal(await close({ beforeDigest: other }), true);
    assert.deepEqual([log.open("alpha"), log.verify("alpha").problems], [[], []]);
    assert.equal(await close(), false);
  });

  it("is only answered for a step of a plan in use, in its own project", async () => {
    const { world, log, store, close } = await prepare();
    await store();
    const unused = world.approve(configure);
    for (const over of [
      { approvalRef: `apr_${"0".repeat(32)}` },
      { approvalRef: unused.approvalRef, planDigest: unused.binding.planDigest },
      { planDigest: other },
      { operationId: "workers.scripts.delete" },
      { target: { ...configure.target, alias: "jobs-dev" } },
      { context: world.context({ projectKey: "beta" }) },
      { context: world.context({ environment: "production" }) },
    ]) {
      await assert.rejects(close(over), /not a step/, JSON.stringify(Object.keys(over)));
    }
    await assert.rejects(close({ context: { ...world.context() } }), /not made by the host/);
    assert.equal(log.open("alpha").length, 1);
  });

  it("is not answered for a start that fits nothing", async () => {
    const { world, log, wish, store, close } = await prepare();
    const first = await store();
    await assert.rejects(close({ beforeDigest: other }), /another state/, "open");
    assert.ok(log.sign(first.eventId));
    await assert.rejects(close({ beforeDigest: other }), /another state/, "signed");
    assert.equal(log.verify("alpha").receipts, 2, "no mark");
    // Once it is settled, the other start can only be that of the second step.
    await log.append(world.event(world.context(), wish, { beforeDigest: start }));
    assert.equal(await close({ beforeDigest: other }), true);
    // A plan with one step cannot have a second one that was never sent.
    const small = await ready();
    const use = small.approve(configure);
    await small.identity.policy.consume(small.context(), use);
    const mine = small.identity.log;
    const single: Wish = { ...configure, use };
    const add_ = (over: Partial<ActivityEvent>) =>
      mine.append(small.event(small.context(), single, { ...over, beforeDigest: start }));
    assert.ok(mine.sign((await add_(intent)).eventId));
    await add_({});
    const one = (beforeDigest: ActivityEvent["beforeDigest"]) =>
      mine.closeUnsent({
        ...{ context: small.ops(), approvalRef: use.approvalRef, beforeDigest },
        ...{ planDigest: use.binding.planDigest, operationId: configure.descriptor.id },
        target: configure.target,
      });
    await assert.rejects(one(other), /another state/);
    assert.equal(await one(start), false);
  });

  it("is closed by the one who asked, or by somebody with a grant", async () => {
    const { world, store, close } = await prepare();
    await store();
    const stranger = world.context({ principalId: "stranger" });
    await assert.rejects(close({ context: stranger }), /no part in the plan/);
    // A grant for something else in the project is not enough.
    const step = [configure.descriptor.id];
    for (const [i, allowed] of [
      { allowedOperationIds: step, resourceAliases: ["jobs-dev"] },
      { allowedOperationIds: [readSettings.descriptor.id], resourceAliases: ["api-dev"] },
    ].entries()) {
      const principalId = "narrow";
      world.load(grant({ principalId, revision: i + 1, ...allowed }));
      await assert.rejects(close({ context: world.context({ principalId }) }), /no part/);
    }
    world.identity.grants.revokeGrant(world.context(), "left");
    assert.equal(await close({ context: world.context({ requestId: "request-2" }) }), true);
  });

  it("can be closed after its approval was revoked, by somebody with a grant for it", async () => {
    const { world, log, wish, store, close } = await prepare();
    await store();
    world.identity.approvals.revoke(wish.use?.approvalRef ?? "");
    const principalId = "helper";
    const allowedOperationIds = [configure.descriptor.id];
    world.load(grant({ principalId, allowedOperationIds, resourceAliases: ["api-dev"] }));
    assert.equal(await close({ context: world.context({ principalId }) }), true);
    assert.deepEqual(log.open("alpha"), []);
  });

  it("is either signed or closed, whichever comes first", async () => {
    for (const order of [0, 1]) {
      await withFile(async (path) => {
        const { world, log, store, close } = await prepare(path);
        const { eventId } = await store();
        const work = [close, () => Promise.resolve().then(() => log.sign(eventId))];
        if (order === 1) work.reverse();
        const [first, second] = await Promise.all(work.map((one) => one()));
        assert.deepEqual([first, second], [true, false]);
        assert.deepEqual(log.verify("alpha").problems, []);
        world.identity.close();
      });
    }
  });
});

describe("changes in the log", () => {
  it("refuses receipts that contradict what is known", async () => {
    const world = await ready();
    const { log } = world.identity;
    const wish: Wish = { ...configure, use: world.approve(configure) };
    const event = (over: Partial<ActivityEvent> = {}) =>
      log.append(world.event(world.context(), wish, over));
    await assert.rejects(event(), /no change fits/);
    await assert.rejects(event({ kind: "reconciliation" }), /no change fits/);
    await assert.rejects(event({ ...intent, status: "ok" }), /does not fit the kind/);
    await assert.rejects(event({ status: "pending" }), /does not fit the kind/);
    await assert.rejects(event({ ...intent, approvalRef: null }), /names its plan/);
    await assert.rejects(event({ ...intent, target: null }), /names its plan/);
    // Refused before anything was tried: there is nothing to settle.
    await event({ status: "denied", errorCode: "policy_denied" });
    const { eventId } = await event(intent);
    for (const kind of ["result", "reconciliation"] as const) {
      await assert.rejects(event({ kind, attempt: 0 }), /no request was signed/);
    }
    assert.deepEqual([log.sign(eventId), log.sign(eventId)], [true, false]);
    await assert.rejects(event(intent), /was not written/, "the same intent twice");
    const other = world.event(world.context({ requestId: "request-2" }), wish);
    await assert.rejects(log.append(other), /no change fits/, "another request");
    await event({ status: "unknown", errorCode: "mutation_uncertain" });
    assert.equal(log.open("alpha").length, 1);
    await event();
    await assert.rejects(event(), /no change fits/);
    const report = log.verify("alpha");
    assert.deepEqual([report.problems, report.receipts], [[], 5], "nothing refused was kept");
  });

  it("lets a reading confirm or correct the answer to the last step", async () => {
    for (const status of ["ok", "failed"] as const) {
      const world = await ready();
      const { log } = world.identity;
      const use = world.approve(configure);
      const wish: Wish = { ...configure, use };
      await world.run(world.context(), wish);
      assert.equal(log.done(use.approvalRef), 1, "the provider said so");
      const reading = { kind: "reconciliation", status } as const;
      const errorCode = status === "ok" ? null : "network_failure";
      await log.append(world.event(world.ops(), wish, { ...reading, errorCode }));
      assert.equal(log.done(use.approvalRef), status === "ok" ? 1 : 0);
      assert.deepEqual([log.open("alpha"), log.verify("alpha").problems], [[], []]);
    }
  });

  it("does not let a late reading touch another approval's change or an earlier step", async () => {
    const world = await ready();
    const { log } = world.identity;
    const jobs: Wish = { ...configure, target: { ...configure.target, alias: "jobs-dev" } };
    const first = world.approve(configure);
    await world.run(world.context(), { ...configure, use: first });
    // Somebody else now changes the same target, and nobody knows how that ended.
    const second = world.approve(configure);
    const context = world.context({ requestId: "request-2" });
    await begin(world, { ...configure, use: second }, context);
    await log.append(world.event(world.ops(), { ...configure, use: first }, reading));
    assert.equal(log.open("alpha").length, 1);
    await log.append(world.event(world.ops(), { ...configure, use: second }, reading));
    assert.deepEqual(log.open("alpha"), []);
    // A second step under the first approval makes the first one history.
    const step = { ...jobs, use: first };
    await begin(world, step);
    const late = log.append(world.event(world.ops(), { ...configure, use: first }, reading));
    await assert.rejects(late, /no change fits/);
    const nameless = world.event(world.ops(), step, { ...reading, approvalRef: null });
    await assert.rejects(log.append(nameless), /no change fits/);
    assert.equal(log.open("alpha").length, 1);
    assert.deepEqual(log.verify("alpha").problems, []);
  });

  it("does not count a step that was only partly applied", async () => {
    const world = await ready();
    const { log } = world.identity;
    const use = world.approve(configure);
    const event = (over: Partial<ActivityEvent>) =>
      log.append(world.event(world.context(), { ...configure, use }, over));
    await begin(world, { ...configure, use });
    for (const kind of ["result", "reconciliation"] as const) {
      await event({ kind, status: "partial" });
      assert.deepEqual([log.open("alpha").length, log.done(use.approvalRef)], [1, 0]);
    }
    await event(reading);
    assert.deepEqual([log.open("alpha").length, log.done(use.approvalRef)], [0, 1]);
    // A later reading that leaves a doubt takes the answer back.
    for (const status of ["partial", "unknown"] as const) {
      await event({ ...reading, status });
      assert.deepEqual([log.open("alpha").length, log.done(use.approvalRef)], [1, 0]);
      assert.deepEqual(log.verify("alpha").problems, []);
      await event(reading);
    }
    assert.deepEqual(log.verify("alpha").problems, []);
  });

  it("keeps what a tool reports, and does not take it for a change", async () => {
    const world = await ready();
    const { log } = world.identity;
    const { approvalRef } = world.approve(configure);
    const tool = { operationId: "tool.change_apply", target: null, planDigest: null, approvalRef };
    await add(world, { ...tool, ...intent });
    await add(world, tool);
    const report = log.verify("alpha");
    assert.deepEqual([report.problems, report.receipts, log.open("alpha")], [[], 2, []]);
    assert.equal(log.done(approvalRef), 0);
    // Only without a target, so that no change can hide behind a tool's name.
    await assert.rejects(add(world, { ...tool, target: configure.target }), /no change fits/);
  });

  it("does not let another principal settle a change with the same request ID", async () => {
    const world = await ready();
    const { log } = world.identity;
    const wish: Wish = { ...configure, use: world.approve(configure) };
    await log.append(world.event(world.context(), wish, intent));
    // `ops` uses the same request ID.
    assert.equal(world.ops().requestId, world.context().requestId);
    const early = { status: "denied", errorCode: "policy_denied", attempt: 0 } as const;
    await log.append(world.event(world.ops(), wish, early));
    await assert.rejects(log.append(world.event(world.ops(), wish)), /no change fits/);
    assert.equal(log.open("alpha").length, 1);
    assert.deepEqual(log.verify("alpha").problems, []);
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

it("the append caller cannot supply chain-owned receipt metadata", async () => {
  const world = await ready();
  const { log } = world.identity;
  for (const extra of [
    { id: "evt_11111111-1111-1111-1111-111111111111" },
    { at: at(60) },
    { salt: "1".repeat(32) },
    { schema: "activity-receipt/1" },
  ])
    await assert.rejects(add(world, extra as Partial<ActivityEvent>), /receipt metadata/);
  assert.equal(log.verify("alpha").receipts, 0);
});
