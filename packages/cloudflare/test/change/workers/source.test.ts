import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { ConnectorError, type ErrorCode } from "@generatedart/cloudflare";
import { VirtualClock } from "@generatedart/cloudflare/core/fixtures";
import { endpointHealth } from "@generatedart/cloudflare/change/workers";
import { ScriptedHttp } from "../../core/transport/provider.ts";
import { CONFIG, LOCK, world, worker } from "./provider.ts";

const code =
  (expected: ErrorCode, reason = /./) =>
  (error: unknown) =>
    error instanceof ConnectorError && error.code === expected && reason.test(error.reason);

void test("a release names the text that was read, and a text that is unclear makes none", async () => {
  const w = world();
  const text = JSON.stringify(CONFIG);
  const first = await w.build(text);
  assert.equal(first.release.source.configDigest, sha256(text));
  assert.equal(first.release.source.lockDigest, sha256(LOCK));
  // The same settings in another file are another release.
  const noted = await w.build(`// a note\n${text}`);
  assert.equal(noted.release.source.configDigest, sha256(`// a note\n${text}`));
  assert.notEqual(noted.releaseRef, first.releaseRef);
  const before = w.commands.length;
  for (const bad of ["{", "", text.replace('"name"', '"name":"other","name"')]) {
    await assert.rejects(w.build(bad), code("invalid_request"));
  }
  assert.equal(w.commands.length, before);
});

void test("health comes from the registered endpoint, and anything unclear is unknown", async () => {
  const url = "https://api-dev.example.test/health";
  const setUp = (endpoints = [{ worker, url }]) => {
    const [http, clock] = [new ScriptedHttp(), new VirtualClock()];
    const check = endpointHealth({ http, clock, endpoints });
    return { http, clock, ask: (target = worker) => clock.drive(check(target, ["v1"])) };
  };
  const cases = [
    [[{}, {}, {}], "healthy", 3],
    [[{ status: 204 }, {}, {}], "healthy", 3],
    [[{}, {}, { status: 500 }], "unhealthy", 3],
    [[{ status: 404 }], "unhealthy", 1],
    [[{ status: 302, headers: { location: "https://other.example.test/" } }], "unhealthy", 1],
    [["unsent"], "unknown", 1],
    [[{}, "lost"], "unknown", 2],
    [["hang"], "unknown", 1],
  ] as const;
  for (const [answers, expected, count] of cases) {
    const { http, clock, ask } = setUp();
    http.answers.push(...answers);
    assert.equal(await ask(), expected, JSON.stringify(answers));
    assert.equal(http.requests.length, count);
    assert.equal(clock.pending, 0);
    for (const request of http.requests) {
      assert.deepEqual(request, { method: "GET", url, headers: { accept: "*/*" }, body: null });
    }
    assert.equal(http.aborted, answers[0] === "hang" ? 1 : 0);
  }
  const { http, ask } = setUp();
  assert.equal(await ask({ ...worker, environment: "production" }), "unknown");
  assert.equal(http.requests.length, 0);

  for (const bad of [
    ...["http://a.example.test/", "https://user:pass@a.example.test/", "a.example.test"],
    ...[
      "https://a.example.test/?key=1",
      "https://a.example.test/#x",
      "https://a.example.test/x/..",
    ],
  ]) {
    assert.throws(() => setUp([{ worker, url: bad }]), /unusable URL/, bad);
  }
  assert.throws(
    () =>
      setUp([
        { worker, url },
        { worker, url },
      ]),
    /two endpoints/,
  );
  const live = new ScriptedHttp();
  live.synthetic = false;
  assert.throws(
    () => endpointHealth({ http: live, clock: new VirtualClock(), endpoints: [] }),
    code("operation_disabled"),
  );
});

void test("a deployment stops when its endpoint says that the Worker is not well", async () => {
  const http = new ScriptedHttp();
  let status = 200;
  http.onSend = () => ({ status });
  const w = world({
    health: endpointHealth({
      ...{ http, clock: new VirtualClock() },
      endpoints: [{ worker, url: "https://api-dev.example.test/health" }],
    }),
  });
  const good = await w.deploy(10);
  assert.equal((await w.run(good)).status, "succeeded");
  const stored = await w.deploy(100);
  status = 503;
  const receipt = await w.run(stored);
  assert.equal(receipt.status, "recovery_required");
  assert.match(receipt.reason ?? "", /the Worker is unhealthy/);
  status = 200;
  assert.equal((await w.run(await w.recover(stored.ref))).status, "succeeded");
});

void test("release content is pinned before the build and duplicate module names are refused", async () => {
  const { buildRelease } = await import("@generatedart/cloudflare/change/workers");
  const w = world();
  const configText = JSON.stringify(CONFIG);
  const input = {
    configText,
    lock: LOCK,
    wranglerEnv: "dev",
    scopeAlias: worker.scopeAlias,
    commit: "a".repeat(40),
  };
  const js = { name: "index.js", bytes: Buffer.from("export default {}") };
  const store = { put: sha256, get: () => Uint8Array.of() };
  const result = await buildRelease(w.context(), input, {
    store,
    directory: w.directory,
    runner: {
      run: () => {
        input.configText = "changed during build";
        return Promise.resolve({ exitCode: 0, files: [js] });
      },
    },
  });
  assert.equal(result.release.source.configDigest, sha256(configText));
  await assert.rejects(
    buildRelease(
      w.context(),
      { ...input, configText },
      {
        store,
        directory: w.directory,
        runner: {
          run: () => Promise.resolve({ exitCode: 0, files: [js, js] }),
        },
      },
    ),
    code("invalid_request", /repeats a module/),
  );
});
