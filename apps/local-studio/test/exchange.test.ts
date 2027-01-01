import assert from "node:assert/strict";
import { test } from "node:test";
import { encode, type Frame, type Invocation } from "../../../native/contracts/v1/frames.mjs";
import { readReply } from "../src/exchange.ts";
import { acceleratorFacts } from "../src/hardware.ts";

const header = { protocol_version: 1, request_id: "fixture-1" } as const;
const call: Invocation = {
  ...header,
  type: "invoke",
  identity: {
    model_id: "fixture",
    revision: "v1",
    adapter_id: "fixture",
    artifact_digest: "a".repeat(64),
    tokenizer_digest: "b".repeat(64),
  },
  deadline_ms: 500,
  context_limit: 8,
  max_output_tokens: 2,
  operation: "generate",
  messages: [{ role: "user", content: "palette" }],
};
const chunk: Frame = { ...header, type: "chunk", sequence: 0, text: "blue" };
const terminal: Frame = {
  ...header,
  type: "result",
  evidence_class: "synthetic",
  finish: "stop",
  latency: { first_token_ms: 1, elapsed_ms: 2 },
  usage: { input_tokens: 1, output_tokens: 1 },
};
const wire = (...frames: Frame[]) => Buffer.concat(frames.map(encode));

test("reads only complete, bounded synthetic worker results for the invoked request", () => {
  assert.deepEqual(readReply(call, wire(chunk, terminal)), {
    state: "result",
    chunks: ["blue"],
    result: terminal,
  });
  const invalid = [
    wire({ ...chunk, request_id: "replayed" }, terminal),
    wire({ ...chunk, sequence: 1 }, terminal),
    wire(chunk, terminal, chunk),
    wire(chunk, { ...terminal, evidence_class: "observed" }),
    wire(chunk, { ...terminal, usage: { input_tokens: 8, output_tokens: 1 } }),
    wire(chunk, { ...terminal, usage: { input_tokens: 0, output_tokens: 0 } }),
    wire(chunk, terminal).subarray(0, -1),
  ];
  for (const candidate of invalid) {
    assert.deepEqual(readReply(call, candidate), { state: "error", code: "invalid_frame" });
  }
  assert.deepEqual(readReply(call, wire(chunk)), { state: "error", code: "worker_failure" });
  assert.deepEqual(readReply(call, wire(chunk, { ...header, type: "error", code: "cancelled" })), {
    state: "error",
    code: "cancelled",
  });
});

test("reports accelerator candidates without claiming engine qualification", () => {
  assert.deepEqual(acceleratorFacts("darwin", "arm64", 0), {
    metal: "detected",
    cuda: "unsupported",
  });
  assert.deepEqual(acceleratorFacts("linux", "x64", 2), { metal: "unsupported", cuda: "detected" });
  assert.deepEqual(acceleratorFacts("linux", "x64", 0), {
    metal: "unsupported",
    cuda: "not_detected",
  });
});
