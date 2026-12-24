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
  ...["queues.create", "queues.update", "queues.delete"],
  ...["queues.consumers.create", "queues.consumers.update"],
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
  const send = async (method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, reads = true) => {
    const request = { method, url: `${API}${path}`, headers: {}, body: null };
    const { body } = await http.send(request, new AbortController().signal);
    if (reads) for await (const part of body) assert.ok(part);
  };
  const make = async (path: string, result: unknown, status = 200, reads = true) => {
    queue.push(answer(result, status));
    await send("POST", path, reads);
  };
  const refuses = (method: "POST" | "PATCH" | "DELETE", path: string, what: string) =>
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
  assert.equal(guard.hasLeftovers, false);
  for (const id of ["refused", "unread", "huge", "7", "null"])
    await refuses("DELETE", `/queues/${id}`, id);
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
  const { guard, make, send, refuses } = rig(scopeOf(["lent"]));
  guard.enter("create");
  await make("/queues", { queue_id: "mine" });
  await make("/queues/mine/consumers", { id: "part" });
  await send("PUT", "/queues/mine/consumers/part");
  await send("DELETE", "/queues/mine");
  assert.equal(guard.hasLeftovers, false, "the part does not have to be removed by itself");

  // The answer names the lent queue too, as the provider's answers do.
  await make("/queues/lent/consumers", { id: "guest", queue_id: "lent" });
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
