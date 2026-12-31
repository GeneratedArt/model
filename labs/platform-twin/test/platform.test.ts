import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clientRequest, createPlatformTwin, type Consumer } from "../src/index.ts";

const lab = (t: TestContext, preview = false, retry = true) => {
  const instance = createPlatformTwin({ preview, retry });
  t.after(() => instance.close());
  return instance;
};
type Lab = ReturnType<typeof lab>;
const read = (instance: Lab, id: string, owner: Consumer = "artist-a", master = false) =>
  instance.request(owner, clientRequest(id, "GET", undefined, master));
async function create(instance: Lab, id: string, owner: Consumer = "artist-a", preview?: string) {
  assert.equal((await instance.request(owner, clientRequest(id, "PUT", preview))).status, 201);
}
const render = (instance: Lab, piece: string, owner: Consumer = "artist-a") => {
  const message = instance.enqueue(owner, piece);
  assert.ok(message);
  assert.equal(instance.deliver(message), "completed");
};

test("create and retain a piece inside a clean lab", async (t) => {
  const instance = lab(t);
  await create(instance, "study");
  assert.deepEqual(await (await read(instance, "study")).json(), { id: "study", release: 1 });
  assert.equal((await read(lab(t), "study")).status, 404);
});
test("render and retrieve a master", async (t) => {
  const instance = lab(t);
  await create(instance, "study");
  render(instance, "study");
  assert.deepEqual(await (await read(instance, "study", "artist-a", true)).json(), {
    id: "study",
    release: 1,
    object: "synthetic-master-1",
  });
});
test("repeat a delivery with one persisted effect", async (t) => {
  const instance = lab(t);
  await create(instance, "study");
  const message = instance.enqueue("artist-a", "study");
  assert.ok(message && instance.retryDuplicate(message));
  assert.equal(instance.deliver(message), "completed");
  assert.equal(instance.deliver(message), "duplicate");
  assert.equal(instance.inspect().objects.length, 1);
  assert.equal(instance.audit().filter(({ event }) => event === "completed").length, 1);
});
test("transient failure retries after virtual delay", async (t) => {
  const instance = lab(t);
  await create(instance, "failed");
  await create(instance, "control", "artist-b");
  render(instance, "control", "artist-b");
  const control = await (await read(instance, "control", "artist-b", true)).json();
  const id = instance.enqueue("artist-a", "failed");
  assert.ok(id && instance.retryDuplicate(id));
  assert.equal(instance.deliver(id, true), "retry");
  assert.equal(instance.deliver(id), "not-due");
  instance.advance(2);
  assert.equal(instance.deliver(id), "completed");
  assert.deepEqual(await (await read(instance, "control", "artist-b", true)).json(), control);
});
test("snapshot replay respects intervening account revocation", async (t) => {
  const instance = lab(t);
  await create(instance, "revoked");
  await create(instance, "control", "artist-b");
  render(instance, "revoked");
  render(instance, "control", "artist-b");
  const old = instance.snapshot();
  instance.revoke("artist-a");
  assert.equal(instance.restore(old), true);
  assert.deepEqual(
    instance.inspect().pieces.map(({ id }) => id),
    ["control"],
  );
  assert.deepEqual(
    instance.inspect().objects.map(([key]) => key),
    ["control/1"],
  );
});

test("rejects foreign route, forged replay handle and malformed input", async (t) => {
  const instance = lab(t, true);
  assert.equal(
    (
      await instance.request(
        "artist-a",
        new Request("https://example.invalid/fixture/pieces/study", { method: "PUT" }),
      )
    ).status,
    404,
  );
  assert.equal(instance.restore({}), false);
  assert.equal(
    (
      await instance.request(
        "artist-a",
        new Request("https://fixture.invalid/fixture/pieces/study", {
          method: "PUT",
          body: '{"schema":2,"preview":"ok"}',
        }),
      )
    ).status,
    400,
  );
  assert.equal(instance.inspect().pieces.length, 0);
});
test("stops oversized body, exhausted queue and invalid clock", async (t) => {
  const instance = lab(t);
  assert.equal(
    (await instance.request("artist-a", clientRequest("big", "PUT", "x".repeat(300)))).status,
    413,
  );
  await create(instance, "study");
  for (let i = 0; i < 32; i++) assert.ok(instance.enqueue("artist-a", "study"));
  assert.equal(instance.enqueue("artist-a", "study"), null);
  assert.throws(() => instance.advance(Infinity), RangeError);
});
test("other owner cannot read, render or replace a piece", async (t) => {
  const instance = lab(t);
  await create(instance, "study");
  render(instance, "study");
  assert.equal((await read(instance, "study", "artist-b")).status, 404);
  assert.equal((await read(instance, "study", "artist-b", true)).status, 404);
  assert.equal(instance.enqueue("artist-b", "study"), null);
  assert.equal((await instance.request("artist-b", clientRequest("study", "PUT"))).status, 404);
});
test("stale delivery and snapshot never displace a newer release", async (t) => {
  const instance = lab(t);
  await create(instance, "study");
  render(instance, "study");
  const old = instance.snapshot();
  const stale = instance.enqueue("artist-a", "study");
  assert.ok(stale);
  assert.equal(instance.revise("artist-a", "study"), true);
  render(instance, "study");
  assert.equal(instance.deliver(stale), "stale");
  instance.restore(old);
  assert.deepEqual(await (await read(instance, "study", "artist-a", true)).json(), {
    id: "study",
    release: 2,
    object: "synthetic-master-2",
  });
  assert.deepEqual(
    instance.inspect().objects.map(([key]) => key),
    ["study/2"],
  );
});
test("revoked consent blocks queued writes and recreation", async (t) => {
  const instance = lab(t);
  await create(instance, "study");
  const pending = instance.enqueue("artist-a", "study");
  assert.ok(pending);
  instance.revoke("artist-a");
  assert.equal(instance.deliver(pending), "stale");
  assert.equal((await instance.request("artist-a", clientRequest("study", "PUT"))).status, 404);
  assert.equal((await instance.request("artist-b", clientRequest("study", "PUT"))).status, 409);
});
test("reversing schema restores old request and response shape", async (t) => {
  const instance = lab(t, true);
  await create(instance, "study", "artist-a", "ice rings");
  assert.equal(
    ((await (await read(instance, "study")).json()) as { preview: string }).preview,
    "ice rings",
  );
  instance.rollbackPreview();
  assert.deepEqual(await (await read(instance, "study")).json(), { id: "study", release: 1 });
  assert.equal(
    (await instance.request("artist-a", clientRequest("new", "PUT", "rings"))).status,
    400,
  );
});
test("same workflow produces identical ordered snapshots and events", async (t) => {
  const run = async () => {
    const instance = lab(t);
    await create(instance, "study");
    render(instance, "study");
    return [instance.inspect(), instance.audit()];
  };
  assert.deepEqual(await run(), await run());
});

test("five case IDs generate stable replay evidence and expose ten seeded invariant failures", async () => {
  const { CASE_IDS, firstViolation, replayPlatformCase } = await import("../src/replay.ts");
  for (const id of CASE_IDS) {
    const replay = await replayPlatformCase(id);
    assert.equal(replay.status, "observed");
    assert.equal(replay.evidence.firstViolatedInvariant, null);
    assert.equal(replay.evidence.remoteParity, "unknown");
    assert.deepEqual(replay, await replayPlatformCase(id));
  }
  assert.equal((await replayPlatformCase("unsupported")).status, "refused");
  const duplicate = await replayPlatformCase("duplicate");
  const restore = await replayPlatformCase("restore");
  assert.equal(duplicate.status, "observed");
  assert.equal(restore.status, "observed");
  const original = duplicate.observation;
  const restored = restore.observation;
  const cases = [
    ["duplicate", { ...original, statuses: [201, 200, 200] }, "response-status"],
    ["duplicate", { ...original, returned: { id: "study", release: 0 } }, "response-contract"],
    [
      "duplicate",
      { ...original, returned: { ...(original.returned as object), owner: "artist-a" } },
      "response-contract",
    ],
    ["duplicate", { ...original, state: { ...original.state, pieces: [] } }, "piece-row"],
    ["duplicate", { ...original, state: { ...original.state, masters: [] } }, "master-row"],
    ["duplicate", { ...original, state: { ...original.state, objects: [] } }, "object-agreement"],
    [
      "duplicate",
      {
        ...original,
        events: original.events.map((event) =>
          event.event === "duplicate" ? { ...event, event: "completed" } : event,
        ),
      },
      "delivery-trace",
    ],
    [
      "duplicate",
      { ...original, events: [...original.events, { tick: -1, event: "duplicate" }] },
      "delivery-trace",
    ],
    [
      "restore",
      { ...restored, state: { ...restored.state, pieces: original.state.pieces } },
      "piece-row",
    ],
    [
      "restore",
      { ...restored, state: { ...restored.state, objects: original.state.objects } },
      "object-agreement",
    ],
  ] as const;
  for (const [id, observation, expected] of cases)
    assert.equal(firstViolation(id, observation as typeof original), expected);
});
