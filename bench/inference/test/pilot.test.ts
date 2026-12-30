import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Cell,
  type FixturePilotProfile,
  planFixturePilot,
  runFixturePilot,
} from "../src/index.ts";

const digest = `sha256:${"a".repeat(64)}`;
const cell: Cell = {
  candidate: "test",
  route: "code",
  runtime: "llama.cpp",
  quantization: "4bit",
  contextTokens: 4096,
  concurrency: 1,
  phase: "warm",
};
const profile: FixturePilotProfile = {
  candidate: {
    id: "test",
    license: "LicenseRef-synthetic",
    revision: "v1",
    routes: ["code"],
    runtimes: ["llama.cpp"],
    weights: { "4bit": digest },
    contextTokens: 4096,
  },
  host: { authorized: true, runtimes: ["llama.cpp"], canRestart: false },
  cell,
  runtimeVersion: "fixture-v1",
  tokenizerDigest: digest,
  licenseEvidenceDigest: digest,
  deviceProfileDigest: digest,
  approvedPrecision: "4bit",
};

test("a reviewed fixture selects one warm cell only", () => {
  const result = planFixturePilot(cell, profile);
  assert.deepEqual(result, {
    status: "planned",
    planned: { cell, pinned: { revision: "v1", weightsDigest: digest }, blocked: [] },
    evidenceClass: "synthetic",
  });
  assert.deepEqual(planFixturePilot({ ...cell, concurrency: 2 }, profile), {
    status: "blocked",
    reasons: ["cell_not_authorized"],
  });
});

test("fails closed on missing trust inputs and incompatible profiles", () => {
  assert.deepEqual(planFixturePilot(cell, null), {
    status: "blocked",
    reasons: ["profile_missing"],
  });
  for (const bad of [
    { ...profile, runtimeVersion: "" },
    { ...profile, tokenizerDigest: "unknown" },
    { ...profile, licenseEvidenceDigest: "unknown" },
    { ...profile, deviceProfileDigest: "unknown" },
  ])
    assert.deepEqual(planFixturePilot(cell, bad), {
      status: "blocked",
      reasons: ["manifest_incomplete"],
    });
  assert.deepEqual(
    planFixturePilot(cell, { ...profile, host: { ...profile.host, authorized: false } }),
    {
      status: "blocked",
      reasons: ["hardware_not_authorized"],
    },
  );
  assert.deepEqual(
    planFixturePilot(cell, { ...profile, candidate: { ...profile.candidate, weights: {} } }),
    {
      status: "blocked",
      reasons: ["weights_not_approved"],
    },
  );
  assert.deepEqual(
    planFixturePilot(cell, {
      ...profile,
      candidate: { ...profile.candidate, runtimes: ["mlx-lm"] },
    }),
    {
      status: "blocked",
      reasons: ["runtime_not_supported"],
    },
  );
});

test("an authorized pilot exercises one synthetic cell and preserves the original default", async () => {
  const result = await runFixturePilot(cell, profile);
  assert.equal(result.status, "complete");
  assert.equal(result.evidenceClass, "synthetic");
  assert.equal(result.rows.length, 20);
  assert.equal(result.closed, true);
  assert.equal((await runFixturePilot(cell, null)).status, "blocked");
});
