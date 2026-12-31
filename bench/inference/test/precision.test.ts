import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import { VirtualClock } from "@generatedart/gateway";
import { type PrecisionPorts, type PrecisionStudy, runPrecisionStudy } from "../src/precision.ts";
import { steadyMemory, syntheticSession } from "../src/synthetic.ts";
import { makeTask } from "../src/workload.ts";

const weights = {
  "4bit": sha256("4-bit fixture"),
  "8bit": sha256("8-bit fixture"),
  reference: sha256("reference fixture"),
};
const study: PrecisionStudy = {
  version: 1,
  candidate: {
    id: "fixture",
    contextTokens: 4096,
    revision: "v1",
    license: "LicenseRef-fixture",
    routes: ["code"],
    runtimes: ["llama.cpp"],
    weights,
  },
  condition: {
    candidate: "fixture",
    runtime: "llama.cpp",
    route: "code",
    contextTokens: 4096,
    concurrency: 1,
    phase: "warm",
  },
  host: { authorized: true, runtimes: ["llama.cpp"], canRestart: false },
  machine: "fixture-cpu",
  runtimeVersion: "fixture-build",
  tokenizer: "words",
  bytesPerToken: 1,
  approval: sha256("review"),
  deviceProfile: sha256("cpu"),
  tokenizerDigest: sha256("words"),
  workloadDigest: sha256("lookup-v1"),
  scorerDigest: sha256("lookup-checker-v1"),
  seed: 351,
  repeat: 1,
  maxOutputTokens: 32,
  deadlineMs: 2000,
  memoryFloorBytes: 1,
  maxLostTasks: 0,
};

function fixture() {
  const clock = new VirtualClock();
  const starts: string[] = [];
  const seeds: number[] = [];
  const ports: PrecisionPorts = {
    evidenceClass: "synthetic",
    clock,
    memory: steadyMemory,
    authorize: () => true,
    verified: () => {
      throw new Error("synthetic attempts cannot qualify");
    },
    workload: (route, seed, bytes) => {
      seeds.push(seed);
      return makeTask(route, seed, bytes);
    },
    open: async (cell) => {
      starts.push(cell.quantization);
      const runner = syntheticSession(
        cell,
        clock,
        { firstTokenMs: 10, outputTokens: 4, msPerToken: 3 },
        undefined,
        { revision: "v1", weightsDigest: weights[cell.quantization] },
      );
      return { ...runner, runtimeVersion: "fixture-build" };
    },
  };
  return { clock, starts, seeds, ports };
}

test("precision arms use the same prompts and never recommend a synthetic model", async () => {
  const { clock, starts, seeds, ports } = fixture();
  const report = await clock.drive(runPrecisionStudy(study, ports));
  assert.deepEqual(starts, ["reference", "8bit", "4bit"]);
  assert.equal(
    report.rows.every(({ result }) => result?.status === "complete"),
    true,
  );
  assert.equal(seeds.length, 69);
  assert.deepEqual(seeds.slice(0, 23), seeds.slice(23, 46));
  assert.deepEqual(seeds.slice(0, 23), seeds.slice(46));
  assert.equal(new Set(seeds.slice(0, 23)).size, 23);
  assert.equal(report.comparisons.length, 2);
  assert.equal(
    report.comparisons.every(({ regressions, verified }) => regressions === 0 && !verified),
    true,
  );
  assert.equal(report.recommendation, null);
});

test("refuses an unapproved arm and stops opening after unconfirmed teardown", async () => {
  const { clock, starts, ports } = fixture();
  const denied = await runPrecisionStudy(study, { ...ports, authorize: () => false });
  assert.equal(
    denied.rows.every(({ blocked }) => blocked.includes("arm_not_authorized")),
    true,
  );
  assert.deepEqual(starts, []);
  const report = await clock.drive(
    runPrecisionStudy(study, {
      ...ports,
      open: async (cell) => ({
        ...(await ports.open(cell)),
        close: async () => {
          throw new Error("child state unavailable");
        },
      }),
    }),
  );
  assert.deepEqual(starts, ["reference"]);
  assert.equal(
    report.rows.slice(1).every(({ blocked }) => blocked.includes("teardown_unconfirmed")),
    true,
  );
});
