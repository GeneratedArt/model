import assert from "node:assert/strict";
import { test } from "node:test";
import { Gateway, type ModelAdapter } from "../../../packages/gateway/src/index.ts";
import {
  createLocalProposalGateway,
  proposalInputDigest,
  synthesizeFromLocalGateway,
} from "../src/gateway.ts";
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

function setup(text: string, onCall = () => {}, { hosted = false, unrestricted = false } = {}) {
  const adapter: ModelAdapter = {
    id: "fixture",
    runtime: "fixture",
    hosting: hosted ? "hosted" : "in_process",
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
  const config: ConstructorParameters<typeof Gateway>[0] = {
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
    hosted: hosted ? "enabled" : "disabled",
  };
  return unrestricted ? new Gateway(config) : createLocalProposalGateway(config);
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

test("the approved proposal protocol preserves ordered transforms and refuses unbounded or foreign fields", async () => {
  const fixtures = [
    { kind: "warp", strengthPx: 8 },
    { kind: "echo", spacingPx: 4, copies: 3 },
  ];
  const compile = (operators: unknown) =>
    synthesizeFromLocalGateway(intent, brief, {
      gateway: setup(JSON.stringify({ version: 2, geometry: "contours", operators })),
      current: () => grant,
      now: () => 1,
    });
  const a = await compile(fixtures);
  const b = await compile(fixtures.toReversed());
  assert.equal(a.inference.status, "SUGGESTED");
  assert.equal(b.inference.status, "SUGGESTED");
  const programs = [a, b].map(({ synthesis }) => synthesis.injectedCandidate?.program);
  assert.deepEqual(
    programs.map((program) =>
      program?.nodes.filter(({ id }) => id === "deflect" || id === "echo").map(({ op }) => op),
    ),
    [
      ["warp", "feedback"],
      ["feedback", "warp"],
    ],
  );
  assert.ok(programs.every((program) => program?.seed === intent.seed));
  assert.notEqual(a.synthesis.injectedCandidate?.digest, b.synthesis.injectedCandidate?.digest);
  for (const stages of [
    [...fixtures, fixtures[0]],
    [fixtures[0], fixtures[0]],
    [{ kind: "echo", spacingPx: 4, copies: 100 }],
    [{ kind: "warp", strengthPx: 8, instructions: "download asset" }],
    [{ kind: "shell", command: "true" }],
  ]) {
    const refused = await compile(stages);
    assert.equal(refused.inference.status, "REFUSED");
    assert.equal(refused.synthesis.injectedCandidate, null);
  }
});

test("an unregistered or mismatched gateway cannot invoke an adapter", async () => {
  let invoked = false;
  const onCall = () => {
    invoked = true;
  };
  assert.throws(() => setup("unused", onCall, { hosted: true }), /local_creative_route_required/u);
  const generic = setup("unused", onCall, { hosted: true, unrestricted: true });
  const denied = await synthesizeFromLocalGateway(intent, brief, {
    gateway: generic,
    current: () => grant,
    now: () => 1,
  });
  assert.equal(denied.inference.status, "BLOCKED");
  const wrong = await synthesizeFromLocalGateway(intent, brief, {
    gateway: setup("unused", onCall),
    current: () => ({ ...grant, runtime: "unapproved" }),
    now: () => 1,
  });
  assert.equal(wrong.inference.status, "BLOCKED");
  assert.equal(invoked, false);
});
