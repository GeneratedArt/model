import assert from "node:assert/strict";
import { test } from "node:test";
import { Gateway, type ModelAdapter } from "../../../packages/gateway/src/index.ts";
import { proposalInputDigest, synthesizeFromLocalGateway } from "../src/gateway.ts";
import { compareDevelopmentArms, PILOT_COHORT } from "../src/pilot-cohort.ts";

const weightsDigest = `sha256:${"a".repeat(64)}` as const;
const { brief, intent } = PILOT_COHORT[0]!;
const grant = {
  inputDigest: proposalInputDigest(intent, brief),
  project: "fixture",
  modelId: "test",
  revision: "f1",
  weightsDigest,
  runtime: "fixture",
  expiresAtMs: 200,
};

function setup(text: string, onCall = () => {}) {
  const adapter: ModelAdapter = {
    id: "fixture",
    runtime: "fixture",
    hosting: "in_process",
    synthetic: true,
    concurrency: 1,
    countTokens: async () => 10,
    async *chat() {
      onCall();
      yield { type: "text", text };
      yield { type: "done", finish: "stop" };
    },
    async embed() {
      throw new Error("not used");
    },
    async rerank() {
      throw new Error("not used");
    },
  };
  return new Gateway({
    adapters: [adapter],
    models: [
      {
        id: "test",
        adapterId: adapter.id,
        runtimeName: "test",
        revision: "f1",
        weightsDigest,
        tokenizer: "synthetic",
        quantization: "none",
        operations: ["generate"],
        routes: ["creative_code"],
        contextTokens: 4096,
        maxOutputTokens: 128,
        imageTokens: null,
        maxClassification: "public",
        rights: {
          license: "LicenseRef-fixture",
          status: "verified",
          permittedPurposes: ["local-inference"],
          basis: null,
          expiresAt: null,
        },
        enabled: true,
      },
    ],
    routes: [{ route: "creative_code", models: ["test"], fallback: false }],
    policy: () => ({ allow: true, reason: "synthetic_fixture", policyVersion: "fixture" }),
  });
}

test("structured fixture advice remains synthetic and cannot override locked graph controls", async () => {
  const outcome = await synthesizeFromLocalGateway(intent, brief, {
    gateway: setup('{"family":"contours","finish":"echo"}'),
    current: () => grant,
    now: () => 1,
  });
  assert.equal(outcome.inference.status, "SUGGESTED");
  assert.ok("evidenceClass" in outcome.inference);
  assert.equal(outcome.inference.evidenceClass, "synthetic");
  assert.equal(
    outcome.synthesis.injectedCandidate?.program.controls.find((c) => c.name === "density")?.locked,
    true,
  );
});

test("unknown graph fields and withdrawn approval never provide a candidate", async () => {
  const malformed = await synthesizeFromLocalGateway(intent, brief, {
    gateway: setup('{"family":"contours","finish":"echo","javascript":"1"}'),
    current: () => grant,
    now: () => 1,
  });
  assert.equal(malformed.inference.status, "REFUSED");
  assert.equal(malformed.synthesis.injectedCandidate, null);
  let live = true;
  const revoked = await synthesizeFromLocalGateway(intent, brief, {
    gateway: setup('{"family":"contours","finish":"echo"}', () => {
      live = false;
    }),
    current: () => (live ? grant : null),
    now: () => 1,
  });
  assert.deepEqual(revoked.inference, {
    status: "BLOCKED",
    reason: "approval_ended",
    inputDigest: grant.inputDigest,
  });
  assert.equal(revoked.synthesis.injectedCandidate, null);
});

test("reports eight matched comparison rows and leaves model execution blocked", () => {
  const { rows, artworkSandbox } = compareDevelopmentArms();
  assert.equal(rows.length, 8);
  assert.equal(artworkSandbox, "BLOCKED");
  for (const row of rows) {
    assert.equal(row.model.status, "BLOCKED");
    assert.equal(row.cases.length, 3);
    const searched = row.cases[2];
    assert.equal(searched?.status, "SYNTHETIC_VERIFIED");
    assert.deepEqual(searched.problems, []);
    assert.equal(searched.sensitivity?.rollbackExact, true);
    assert.equal(searched.sensitivity.frameChanged, true);
  }
});
