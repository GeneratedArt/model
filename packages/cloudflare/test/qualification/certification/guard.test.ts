import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HttpFailure,
  type HttpPort,
  type HttpResponse,
} from "../../../src/core/contracts/index.ts";
import {
  descriptorDigest,
  Guard,
  type Scope,
  type StopRule,
} from "../../../src/qualification/certification/index.ts";
import { World } from "./world.ts";

const ACCOUNT = "a".repeat(32);
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`;
const IDS = [
  ...["r2.buckets.create", "r2.buckets.delete", "workers.scripts.delete"],
  ...["workers.domains.attach", "d1.databases.create", "d1.databases.delete"],
  ...["queues.create", "queues.update", "queues.delete"],
  ...["queues.consumers.create", "queues.consumers.update"],
  ...["workers.versions.create", "d1.restore"],
];
const base = new World("dev_write").scope;
const scopeOf = (disposable: readonly string[] = [], change: Partial<Scope> = {}): Scope => {
  assert.ok(base.trials);
  return {
    ...base,
    operations: IDS.map((id) => ({ id, descriptorDigest: descriptorDigest(id) })),
    trials: {
      ...base.trials,
      disposable,
      steps: { create: IDS, deploy: IDS, rollback: IDS, cleanup: IDS },
    },
    ...change,
  };
};
const answer = (result: unknown, status = 200): HttpResponse => ({
  ...{ status, headers: {} },
  body: (async function* () {
    const bytes = new TextEncoder().encode(JSON.stringify({ success: status < 300, result }));
    // In two parts, as a network would.
    await Promise.resolve();
    yield bytes.subarray(0, 5);
    yield bytes.subarray(5);
  })(),
});

/** A guard over a provider that answers what the test says. */
function rig(scope = scopeOf()) {
  const stops: StopRule[] = [];
  const queue: HttpResponse[] = [];
  const hooks = { mayGoOn: (): Promise<StopRule | null> => Promise.resolve(null) };
  const guard = new Guard(
    scope,
    [ACCOUNT],
    () => hooks.mayGoOn(),
    (rule) => stops.push(rule),
  );
  const http: HttpPort = guard.wrap({
    synthetic: true,
    send: () => Promise.resolve(queue.shift() ?? answer(null)),
  });
  const send = async (
    method: "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    reads = true,
    body: string | null = null,
  ) => {
    const request = { method, url: `${API}${path}`, headers: {}, body };
    const { body: response } = await http.send(request, new AbortController().signal);
    if (reads) for await (const part of response) assert.ok(part);
  };
  const make = async (path: string, result: unknown, status = 200, reads = true) => {
    queue.push(answer(result, status));
    await send("POST", path, reads);
  };
  const refuses = (method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, what: string) =>
    assert.rejects(
      send(method, path),
      (error) => error instanceof HttpFailure && !error.sent,
      what,
    );
  return { ...{ guard, stops, hooks, send, make, refuses }, answers: queue };
}

test("only what the provider confirmed as made belongs to the trial", async () => {
  const { guard, make, refuses, send } = rig();
  guard.enter("create");
  await make("/queues", { queue_id: "refused" }, 409);
  await make("/queues", { queue_id: "unread" }, 200, false);
  await make("/queues", { queue_id: "huge", more: "x".repeat(300_000) });
  await make("/queues", null);
  await make("/queues", { queue_id: 7 });
  assert.equal(guard.hasLeftovers, true, "three were made, and nobody can remove them by name");
  for (const id of ["refused", "unread", "huge", "7", "null"])
    await refuses("DELETE", `/queues/${id}`, id);
  guard.enter("create");
  await make("/queues", { queue_id: "refused" }, 409);
  assert.equal(guard.hasLeftovers, false, "a clear refusal made nothing");
  await make("/queues", { queue_id: "mine", queue_name: "cert-1" });
  assert.equal(guard.hasLeftovers, true);
  await refuses("DELETE", "/queues/cert-1", "its name is no ID here");
  await send("DELETE", "/queues/mine");
  assert.equal(guard.hasLeftovers, false);
  await refuses("DELETE", "/queues/mine", "it is gone");
});

test("a delete that was refused removes nothing", async () => {
  const { guard, make, send, answers } = rig();
  guard.enter("create");
  await make("/queues", { queue_id: "mine" });
  answers.push(answer(null, 409));
  await send("DELETE", "/queues/mine");
  assert.equal(guard.hasLeftovers, true);
});

test("a part goes with its whole, and nothing lent becomes one's own", async () => {
  const { guard, make, send, refuses } = rig(scopeOf(["queues/lent"]));
  guard.enter("create");
  await make("/queues", { queue_id: "mine" });
  await make("/queues/mine/consumers", { id: "part" });
  await send("PUT", "/queues/mine/consumers/part");
  await send("DELETE", "/queues/mine");
  assert.equal(guard.hasLeftovers, false, "the part does not have to be removed by itself");

  // The answer names the lent queue too, as the provider's answers do.
  await make("/queues/lent/consumers", { consumer_id: "guest", queue_id: "lent" });
  await refuses("DELETE", "/queues/lent", "it was lent");
  await make("/queues", { queue_id: "lent" });
  await refuses("DELETE", "/queues/lent", "whatever an answer says");
});

test("a new trial owns nothing of the one before, and between steps nothing is allowed", async () => {
  const { guard, make, send, refuses } = rig();
  await refuses("POST", "/queues", "before the first step");
  guard.enter("create");
  await make("/queues", { queue_id: "old" });
  guard.enter("deploy");
  await send("PATCH", "/queues/old");
  guard.leave();
  await refuses("PATCH", "/queues/old", "after the step");
  guard.enter("create");
  await refuses("DELETE", "/queues/old", "in the next trial");
});

test("what changes while a request waits for permission counts", async () => {
  const waiting = async (change: (guard: Guard) => void) => {
    const { guard, stops, hooks, refuses } = rig();
    guard.enter("create");
    hooks.mayGoOn = () => {
      change(guard);
      return Promise.resolve(null);
    };
    await refuses("POST", "/queues", "it was too late");
    assert.equal(guard.sent, 0);
    return stops;
  };
  assert.deepEqual(
    await waiting((guard) => {
      guard.leave();
    }),
    ["unexpected_request"],
  );
  assert.deepEqual(
    await waiting((guard) => {
      guard.close();
    }),
    ["unexpected_request"],
  );
});

test("requests at the same time cannot pass the cap together", async () => {
  const { guard, stops, send } = rig(scopeOf([], { requestCap: 2 }));
  guard.enter("create");
  const all = await Promise.allSettled(Array.from({ length: 5 }, () => send("POST", "/queues")));
  assert.equal(all.filter(({ status }) => status === "fulfilled").length, 2);
  assert.equal(guard.sent, 2);
  assert.ok(stops.every((rule) => rule === "request_cap"));
});

test("a thing is known by its kind, and by the name that its paths use", async () => {
  const { guard, make, send, refuses } = rig();
  guard.enter("create");
  await make("/r2/buckets", { name: "api" });
  await refuses("DELETE", "/workers/scripts/api", "a Worker of the same name");
  assert.equal(guard.hasLeftovers, true);
  await make("/queues", { queue_id: "q1", name: "x", id: "y" });
  for (const id of ["x", "y"]) await refuses("DELETE", `/queues/${id}`, id);
  await make("/d1/database", { uuid: "d1", name: "drill" });
  await refuses("DELETE", "/d1/database/drill", "databases go by their ID");
  for (const path of ["/r2/buckets/api", "/queues/q1", "/d1/database/d1"])
    await send("DELETE", path);
  assert.equal(guard.hasLeftovers, false);
});

test("a change that names nothing in its path is refused", async () => {
  const { guard, send, stops } = rig(scopeOf(["workers/scripts/api"]));
  guard.enter("create");
  await assert.rejects(send("PUT", "/workers/domains"));
  assert.deepEqual([stops, guard.sent], [["unexpected_request"], 0]);
});

test("what was lent is lent as one kind", async () => {
  const { guard, send, refuses } = rig(scopeOf(["queues/api"]));
  guard.enter("create");
  await refuses("PATCH", "/queues/api", "missing an independently verified projection");
  guard.beginRestoration([`/client/v4/accounts/${ACCOUNT}/queues/api`]);
  const settings = '{"settings":{"delivery_paused":true}}';
  await send("PATCH", "/queues/api", true, settings);
  await assert.rejects(
    send(
      "PATCH",
      "/queues/api",
      true,
      '{"settings":{"target":{"queue_id":"theirs"}},"settings":{"delivery_paused":true}}',
    ),
  );
  await assert.rejects(send("PATCH", "/queues/api?target=theirs", true, settings));
  assert.equal(guard.sent, 1);
  await refuses("DELETE", "/queues/api", "lent, not given");
  await refuses("DELETE", "/workers/scripts/api", "another kind");
});

test("a creation without a clear answer counts as left behind", async () => {
  for (const [end, left] of [
    [() => Promise.reject(new HttpFailure(true)), true],
    [() => Promise.reject(new HttpFailure(false)), false],
    [() => Promise.resolve(answer(null, 502)), true],
    [() => Promise.resolve(answer(null, 408)), true],
    [() => Promise.resolve(answer(null, 429)), false],
  ] as const) {
    const guard = new Guard(
      scopeOf(),
      [ACCOUNT],
      () => Promise.resolve(null),
      () => undefined,
    );
    guard.enter("create");
    const request = { method: "POST", url: `${API}/queues`, headers: {}, body: null } as const;
    const http = guard.wrap({ synthetic: true, send: end });
    await http.send(request, new AbortController().signal).catch(() => undefined);
    assert.equal(guard.hasLeftovers, left);
  }
});

test("two first requests at the same time cannot go to two providers", async () => {
  const stops: StopRule[] = [];
  const guard = new Guard(
    scopeOf(),
    [ACCOUNT],
    () => Promise.resolve(null),
    (rule) => stops.push(rule),
  );
  guard.enter("create");
  const request = { method: "POST", url: `${API}/queues`, headers: {}, body: null } as const;
  const { signal } = new AbortController();
  const both = [true, false].map((synthetic) =>
    guard.wrap({ synthetic, send: () => Promise.resolve(answer(null)) }).send(request, signal),
  );
  const states = (await Promise.allSettled(both)).map(({ status }) => status);
  assert.deepEqual(states, ["fulfilled", "rejected"]);
  assert.deepEqual([stops, guard.sent, guard.synthetic], [["mixed_networks"], 1, true]);
});

test("a name that would be a longer path is no name, and unknown things stay unknown", async () => {
  const { guard, make, send, refuses } = rig(scopeOf(["queues/mine"]));
  guard.enter("create");
  await make("/queues", { queue_id: "mine/consumers/theirs" });
  await refuses("PUT", "/queues/mine/consumers/theirs", "it was never made");
  await make("/queues", { queue_id: "known" });
  await send("DELETE", "/queues/known");
  assert.equal(guard.hasLeftovers, true, "the first one is still somewhere");
});

test("a part of something lent has to be removed by itself", async () => {
  const { guard, make, send } = rig(scopeOf(["queues/lent", "workers/scripts/api"]));
  guard.enter("create");
  await make("/queues/lent/consumers", { consumer_id: "guest", queue_id: "lent" });
  assert.equal(guard.hasLeftovers, true, "the lent queue stays, and so does this");
  await send("PUT", "/queues/lent/consumers/guest");
  guard.enter("create");
  assert.deepEqual(guard.lasting, {});

  // It goes with its own database, so it does not outlast the trial.
  await make("/d1/database", { uuid: "d1" });
  await make("/d1/database/d1/time_travel/restore", { bookmark: "b" });
  await send("DELETE", "/d1/database/d1");
  assert.deepEqual([guard.hasLeftovers, guard.lasting], [false, {}]);

  // Nobody can delete a version. The report has to say so, and the trial can still be clean.
  await make("/workers/scripts/api/versions", { id: "v1" });
  await make("/workers/scripts/api/versions", null, 400);
  assert.equal(guard.hasLeftovers, false);
  guard.enter("create");
  await make("/workers/scripts/api/versions", { id: "v2" });
  assert.deepEqual(guard.lasting, { "workers.versions.create": 2 }, "of all trials");
});

test("a removal counts only if the provider says that it worked", async () => {
  const text = (body: string, status = 200): HttpResponse => ({
    ...{ status, headers: {} },
    body: (async function* () {
      await Promise.resolve();
      yield new TextEncoder().encode(body);
    })(),
  });
  for (const [body, left, status] of [
    ["", true, 502],
    [`{"success":true,"more":"${"x".repeat(300_000)}"}`, true],
    ['{"success":false,"result":null}', true],
    ['{"result":null}', true],
    ["<html>busy</html>", true],
    ['{"success":true,"result":null}', false],
    ["", false],
  ] as const) {
    const { guard, make, send, answers } = rig();
    guard.enter("create");
    await make("/queues", { queue_id: "mine" });
    answers.push(text(body, status));
    await send("DELETE", "/queues/mine");
    assert.equal(guard.hasLeftovers, left, body.slice(0, 40));
  }
});
