import assert from "node:assert/strict";
import { test } from "node:test";
import { encode, type Frame, type Invocation } from "../../../native/contracts/v1/frames.mjs";
import { readReply } from "../src/exchange.ts";
import {
  approveNeural,
  createNeuralGateway,
  inspectNeural,
  type NeuralApproval,
} from "../src/neural.ts";

const digest = "1".repeat(64);
const approval: NeuralApproval = {
  schema: "generatedart.cpu-gguf-approval/v1",
  project: "fixture",
  expiresAtMs: 200,
  hostDigest: digest,
  python: { path: "/nonexistent/python", digest },
  supervisor: { path: "/nonexistent/supervisor", digest },
  workerSourceDigest: digest,
  runtimeVersion: "fixture-version",
  runtimeDigest: digest,
  artifact: {
    path: "/nonexistent/fixture.gguf",
    modelId: "test",
    family: "fixture",
    revision: "f1",
    weightsDigest: digest,
    tokenizerDigest: digest,
    quantization: "Q4",
    license: "LicenseRef-fixture",
    licenseFile: "/nonexistent/LICENSE",
    licenseDigest: digest,
    purposes: ["local-inference"],
  },
  routes: ["code"],
  contextTokens: 4096,
  maxOutputTokens: 128,
  memoryBytes: 2 ** 30,
  renderHeadroomBytes: 0,
  wallMs: 6000,
  tokenizerFormat: "gguf-embedded",
  decoding: "greedy-raw-text",
  modalities: ["text"],
  toolCalling: "unsupported",
};

test("GGUF approval requires a scoped profile and embedded tokenizer identity", () => {
  assert.deepEqual(approveNeural(approval, 100), approval);
  assert.equal(approveNeural({ ...approval, options: ["--unsafe"] }, 100), null);
  assert.equal(approveNeural({ ...approval, routes: ["vision"] }, 100), null);
  assert.equal(approveNeural({ ...approval, routes: ["code", "code"] }, 100), null);
  assert.equal(
    approveNeural(
      { ...approval, artifact: { ...approval.artifact, tokenizerDigest: "2".repeat(64) } },
      100,
    ),
    null,
  );
  assert.deepEqual(inspectNeural("/nonexistent/approval.json"), {
    status: "BLOCKED",
    reason: "approval_invalid",
  });
  assert.throws(
    () =>
      createNeuralGateway({
        status: "PREFLIGHT_READY",
        approval,
        approvalDigest: digest,
        namespace: "net:[0]",
        artifactBytes: 4,
      }),
    { code: "policy_denied", reason: "unverified_preflight" },
  );
});

test("fixture and native replies cannot borrow one another's evidence class", () => {
  const header = { protocol_version: 1 as const, request_id: "native-run" };
  const call: Invocation = {
    ...header,
    type: "invoke",
    identity: {
      adapter_id: "llama-cpp-cpu",
      model_id: "test",
      revision: "f1",
      artifact_digest: digest,
      tokenizer_digest: digest,
    },
    deadline_ms: 1000,
    context_limit: 64,
    max_output_tokens: 4,
    operation: "generate",
    messages: [{ role: "user", content: "sketch" }],
  };
  const chunk: Frame = { ...header, type: "chunk", sequence: 0, text: "○" };
  const result: Frame = {
    ...header,
    type: "result",
    evidence_class: "observed",
    finish: "stop",
    usage: { input_tokens: 2, output_tokens: 2 },
    latency: { first_token_ms: 1, elapsed_ms: 2 },
  };
  const wire = Buffer.concat([encode(chunk), encode(result)]);
  assert.equal(readReply(call, wire).state, "error");
  assert.equal(readReply(call, wire, "observed").state, "result");
  const fixture = Buffer.concat([
    encode(chunk),
    encode({ ...result, evidence_class: "synthetic" }),
  ]);
  assert.equal(readReply(call, fixture, "observed").state, "error");
  assert.equal(readReply(call, encode(result), "observed").state, "error");
});
