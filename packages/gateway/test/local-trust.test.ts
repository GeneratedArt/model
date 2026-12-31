import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAdapter, type LocalTrustQuery, type ModelAdapter } from "../src/index.ts";
import { model, request, setup } from "./helpers.ts";

const weightsDigest = `sha256:${"a".repeat(64)}`;

function fixture() {
  const scripted = new FakeAdapter();
  let counting = 0;
  const adapter: ModelAdapter = {
    id: scripted.id,
    runtime: "supervised-fixture",
    hosting: "in_process",
    synthetic: false,
    concurrency: 1,
    chat: scripted.chat.bind(scripted),
    embed: scripted.embed.bind(scripted),
    rerank: scripted.rerank.bind(scripted),
    countTokens: async (call) => {
      counting++;
      return scripted.countTokens(call);
    },
  };
  return { adapter, scripted, counting: () => counting };
}

test("supervised trust denial precedes adapter context counting", async () => {
  const { adapter, scripted, counting } = fixture();
  const checks: LocalTrustQuery[] = [];
  const { gateway } = setup({
    adapters: [adapter],
    models: [model({ weightsDigest })],
    localTrust: (query) => {
      checks.push(query);
      return false;
    },
  });
  await assert.rejects(gateway.run(request()), {
    code: "policy_denied",
    reason: "local_trust_denied",
  });
  assert.equal(counting(), 0);
  assert.equal(scripted.calls.length, 0);
  assert.deepEqual(checks, [
    {
      stage: "count",
      adapterId: adapter.id,
      runtime: adapter.runtime,
      model: {
        id: "synthetic-coder",
        revision: "r1",
        weightsDigest,
        tokenizer: "words",
        quantization: "none",
      },
    },
  ]);
});

test("rechecks provenance after asynchronous context counting", async () => {
  const { adapter, scripted, counting } = fixture();
  const stages: LocalTrustQuery["stage"][] = [];
  const { gateway } = setup({
    adapters: [adapter],
    models: [model({ weightsDigest })],
    localTrust: ({ stage }) => {
      stages.push(stage);
      return stage === "count";
    },
  });
  await assert.rejects(gateway.run(request()), {
    code: "policy_denied",
    reason: "local_trust_denied",
  });
  assert.equal(counting(), 1);
  assert.equal(scripted.calls.length, 0);
  assert.deepEqual(stages, ["count", "invoke"]);
});

test("missing weights cannot be authorized by an affirmative verifier", async () => {
  const { adapter, scripted } = fixture();
  const { gateway } = setup({ adapters: [adapter], localTrust: () => true });
  await assert.rejects(gateway.run(request()), {
    code: "policy_denied",
    reason: "local_trust_denied",
  });
  assert.equal(scripted.calls.length, 0);
});

test("a local address and configured weight digest cannot replace the verifier", async () => {
  const { adapter, counting, scripted } = fixture();
  const { gateway } = setup({ adapters: [adapter], models: [model({ weightsDigest })] });
  await assert.rejects(gateway.run(request()), {
    code: "policy_denied",
    reason: "local_trust_denied",
  });
  assert.equal(counting(), 0);
  assert.equal(scripted.calls.length, 0);
});
