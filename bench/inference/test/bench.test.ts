import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import type { FakeStep, GatewayResult, OperationOutput } from "@generatedart/gateway";
import { parseRecord, serializeRecord, sha256 } from "@generatedart/contracts";
import {
  type Candidate,
  CANDIDATES,
  type Cell,
  cellId,
  type CellResult,
  compare,
  decideCapacity,
  makeTask,
  type MemoryReading,
  parseMeminfo,
  planMatrix,
  runCell,
  type RunOptions,
  solveLookup,
  squaresPng,
  steadyMemory,
  syntheticOptions,
  syntheticSession,
  toReceipt,
  wilson,
} from "../src/index.ts";

const cell: Cell = {
  candidate: "synthetic",
  route: "code",
  runtime: "llama.cpp",
  quantization: "4bit",
  contextTokens: 4096,
  concurrency: 1,
  phase: "warm",
};
const timing = { firstTokenMs: 400, outputTokens: 21, msPerToken: 20 };
type Complete = Extract<CellResult, { status: "complete" }>;

async function run(
  overrides: Partial<Cell> = {},
  script?: (call: number, answer: string) => readonly FakeStep[],
  options: Partial<RunOptions> = {},
) {
  const defaults = syntheticOptions(timing);
  const { clock } = defaults;
  const open = async (c: Cell) => syntheticSession(c, clock, timing, script);
  return clock.drive(
    runCell({ cell: { ...cell, ...overrides }, blocked: [] }, { ...defaults, open, ...options }),
  );
}
async function complete(...args: Parameters<typeof run>): Promise<Complete> {
  const result = await run(...args);
  assert.equal(result.status, "complete");
  return result;
}
const call = (answer: string): FakeStep => ({
  type: "tool_call",
  name: "lookup_symbol",
  argumentsJson: answer,
});
const done: FakeStep = { type: "done", finish: "stop" };
const result = (output: OperationOutput) => ({ output }) as GatewayResult;

describe("timing on a synthetic clock", () => {
  it("computes time to first token, rates and throughput exactly", async () => {
    const { summary, rows, evidenceClass } = await complete();
    assert.equal(evidenceClass, "synthetic");
    assert.equal(rows.length, 20);
    assert.equal(summary.wallMs, 16_000);
    assert.deepEqual(summary.firstTokenMs, { p50: 400, p95: 400, samples: 20 });
    assert.deepEqual(summary.latencyMs, { p50: 800, p95: 800, samples: 20 });
    assert.equal(summary.prefillTokensPerSecond?.p50, 2500);
    assert.equal(summary.decodeTokensPerSecond?.p50, 50);
    assert.equal(summary.acceptedPerHour, 4500);
  });

  it("scales throughput, not latency, with concurrency", async () => {
    const { summary } = await complete({ concurrency: 4 });
    assert.equal(summary.wallMs, 4000);
    assert.equal(summary.latencyMs?.p95, 800);
    assert.equal(summary.acceptedPerHour, 18_000);
  });

  it("excludes exactly three warm-ups, and none from a cold cell", async () => {
    const slowStart = (n: number, answer: string): FakeStep[] => [
      { type: "wait", ms: n <= 3 ? 9000 : 100 },
      call(answer),
      done,
    ];
    assert.equal((await complete({}, slowStart)).summary.latencyMs?.p95, 100);
    const cold = await complete({ phase: "cold" }, slowStart);
    assert.equal(cold.summary.latencyMs?.p95, 9000);
  });

  it("leaves unreported token counts unknown", async () => {
    const { summary } = await complete({}, (_, answer) => [
      { type: "wait", ms: 10 },
      call(answer),
      done,
    ]);
    assert.equal(summary.decodeTokensPerSecond, null);
    assert.equal(summary.prefillTokensPerSecond, null);
  });
});

describe("scoring", () => {
  it("counts failures against acceptance and never retries them", async () => {
    let calls = 0;
    const { summary, rows } = await complete({}, (n, answer) => {
      calls++;
      // Calls 1 to 3 are warm-ups. Then one fault, one wrong answer and one invalid call.
      if (n === 4) return [{ type: "fail", kind: "transient" }];
      if (n === 5) return [call('{"name":"sym_aaaaaa","line":1}'), done];
      if (n === 6) return [call('{"name":"wrong"}'), done];
      return [{ type: "wait", ms: 10 }, call(answer), done];
    });
    assert.equal(calls, 23);
    assert.equal(summary.failures, 2);
    assert.equal(summary.validToolCalls?.hits, 18);
    assert.deepEqual([summary.accepted.hits, summary.accepted.total], [17, 20]);
    assert.deepEqual(
      rows.slice(0, 3).map((row) => row.outcome),
      ["adapter_failure", "ok", "invalid_tool_call"],
    );
  });

  it("matches published Wilson intervals", () => {
    // 45/50 and 0/20, checked against the closed form.
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual - expected) < 5e-4, String(actual));
    near(wilson(45, 50).low, 0.7864);
    near(wilson(45, 50).high, 0.9565);
    near(wilson(0, 20).high, 0.1611);
    assert.equal(wilson(0, 20).low, 0);
    assert.deepEqual(wilson(0, 0), { hits: 0, total: 0, low: 0, high: 1 });
  });
});

describe("early stops", () => {
  it("stops at the memory floor without a score", async () => {
    let reads = 0;
    const memory = (): MemoryReading => ({
      usedBytes: 15e9,
      availableBytes: ++reads > 20 ? 5e8 : 2e9,
      swapUsedBytes: 0,
      vramUsedBytes: null,
    });
    const stopped = await run({}, undefined, { memory });
    assert.ok(stopped.status === "stopped" && stopped.reason === "memory_floor");
    assert.ok(stopped.rows.length < 20);
    assert.ok(!("summary" in stopped));
  });

  it("stops when the runtime dies, as after running out of memory", async () => {
    const stopped = await run({ concurrency: 2 }, (n, answer) =>
      n > 8 ? [{ type: "fail", kind: "unavailable" }] : [call(answer), done],
    );
    assert.ok(stopped.status === "stopped" && stopped.reason === "runtime_lost");
  });

  it("stops on a failed start, a failed warm-up or cancellation", async () => {
    const reason = async (...args: Parameters<typeof run>) => {
      const stopped = await run(...args);
      return stopped.status === "stopped" ? stopped.reason : stopped.status;
    };
    const open = () => Promise.reject(new Error("no runtime"));
    assert.equal(await reason({}, undefined, { open }), "runtime_not_started");
    assert.equal(await reason({}, () => [{ type: "crash" }]), "warmup_failed");
    assert.equal(await reason({}, undefined, { signal: AbortSignal.abort() }), "cancelled");
  });

  it("does not believe a synthetic runtime that claims to be real", async () => {
    const defaults = syntheticOptions(timing);
    const { clock } = defaults;
    const open = async (c: Cell) => ({
      ...syntheticSession(c, clock, timing),
      evidenceClass: "observed" as const,
    });
    const claimed = await clock.drive(runCell({ cell, blocked: [] }, { ...defaults, open }));
    assert.ok(claimed.status === "complete" && claimed.evidenceClass === "synthetic");
  });
});

describe("matrix", () => {
  const frozen: Candidate = {
    id: "frozen",
    routes: ["code"],
    revision: "r1",
    license: "LicenseRef-synthetic",
    weights: { "4bit": sha256("synthetic") },
    runtimes: ["llama.cpp"],
    contextTokens: 16384,
  };

  it("blocks every named candidate until its facts are frozen", () => {
    const host = { authorized: true, runtimes: ["llama.cpp"], canRestart: true } as const;
    const planned = planMatrix(CANDIDATES, host);
    assert.equal(planned.length, 6 * 4 * 3 * 3 * 3 * 2);
    assert.ok(planned.every((p) => p.blocked.includes("model_not_frozen")));
  });

  it("runs only what is authorized, approved, installed and supported", () => {
    const host = { authorized: true, runtimes: ["llama.cpp"], canRestart: false } as const;
    const runnable = planMatrix([frozen], host).filter((p) => p.blocked.length === 0);
    // One runtime, one quantization, two contexts, three concurrencies, warm only.
    assert.equal(runnable.length, 6);
    assert.ok(runnable.every((p) => p.cell.contextTokens <= 16384 && p.cell.phase === "warm"));
    const unauthorized = planMatrix([frozen], { ...host, authorized: false });
    assert.ok(unauthorized.every((p) => p.blocked.includes("hardware_not_authorized")));
  });

  it("does not run a blocked cell", async () => {
    const outcome = await runCell(
      { cell, blocked: ["hardware_not_authorized"] },
      { ...syntheticOptions(timing), open: () => assert.fail("opened") },
    );
    assert.equal(outcome.status, "blocked");
  });
});

describe("comparison and capacity", () => {
  // Relabelled only to exercise the decision rules, which refuse synthetic input.
  const observed = (
    base: Complete,
    id: Partial<Cell>,
    summary: Partial<Complete["summary"]> = {},
  ): Complete => ({
    ...base,
    evidenceClass: "observed",
    cell: { ...base.cell, ...id },
    summary: { ...base.summary, ...summary },
  });
  const need = { minAcceptedLow: 0.5, maxLatencyP95Ms: 1000, renderBytes: 2e9, safetyBytes: 1e9 };

  it("lists blocked and incomplete cells instead of scoring them", async () => {
    const base = await complete();
    const [comparison] = compare([
      observed(base, { candidate: "fast" }, { latencyMs: { p50: 1, p95: 1, samples: 20 } }),
      observed(base, { candidate: "small" }, { peakUsedBytes: 1e9 }),
      observed(base, { candidate: "worse" }, { peakUsedBytes: 5e9 }),
      observed(base, { candidate: "unmeasured" }, { peakUsedBytes: null }),
      {
        cell: { ...cell, candidate: "absent" },
        status: "blocked",
        reasons: ["weights_not_approved"],
      },
    ]);
    const name = (id: string) => id.split("/")[0];
    assert.deepEqual(comparison?.pareto.map(name), ["fast", "small"]);
    assert.deepEqual(comparison.dominated.map(name), ["worse"]);
    assert.deepEqual(
      comparison.excluded.map((e) => [name(e.cell), e.reason]),
      [
        ["unmeasured", "measurement_missing"],
        ["absent", "weights_not_approved"],
      ],
    );
  });

  it("never compares synthetic with observed cells", async () => {
    const base = await complete();
    const conditions = compare([base, observed(base, {})]).map((c) => c.condition);
    assert.deepEqual(conditions, [
      "observed/code/4096ctx/c1/warm",
      "synthetic/code/4096ctx/c1/warm",
    ]);
  });

  it("reports hardware blocked for synthetic results", async () => {
    assert.deepEqual(decideCapacity("code", [await complete()], need), {
      status: "hardware_blocked",
      reason: "no_observed_measurements",
    });
  });

  it("needs measured headroom for simultaneous rendering", async () => {
    const base = await complete();
    const one = observed(base, {});
    const four = observed(base, { concurrency: 4 }, { acceptedPerHour: 9000, peakUsedBytes: 6e9 });
    const reason = (results: CellResult[], change = {}) =>
      decideCapacity("code", results, { ...need, ...change });
    assert.deepEqual(reason([one, four]), {
      status: "decided",
      minimum: cellId(one.cell),
      pilot: cellId(one.cell),
      scale: cellId(four.cell),
    });
    assert.equal(reason([one], { renderBytes: null }).status, "hardware_blocked");
    assert.equal(reason([one], { renderBytes: 12e9 }).status, "no_qualifying_cell");
    assert.equal(reason([one], { minAcceptedLow: 0.9 }).status, "no_qualifying_cell");
    const swapping = observed(base, {}, { swapGrowthBytes: 1 });
    assert.equal(reason([swapping]).status, "no_qualifying_cell");
    assert.equal(decideCapacity("vision", [one], need).status, "hardware_blocked");
  });
});

describe("workloads", () => {
  const input = (route: Cell["route"], seed = 1, bytes = 2000) => makeTask(route, seed, bytes);

  it("sizes lookup prompts, varies them from the start and checks exact answers", () => {
    const task = input("code");
    assert.ok(task.input.operation === "propose_tool");
    const prompt = task.input.messages[0]!.content;
    assert.ok(Math.abs(prompt.length - 2000) < 30);
    const other = input("code", 2).input;
    assert.ok(other.operation === "propose_tool");
    assert.notEqual(other.messages[0]!.content.slice(0, 20), prompt.slice(0, 20));
    const answer = JSON.parse(solveLookup(prompt)) as { name: string; line: number };
    const propose = (args: object, times = 1) =>
      task.accept(
        result({
          kind: "text",
          text: "",
          finish: "stop",
          proposedCalls: Array.from({ length: times }, () => ({
            name: "lookup_symbol",
            arguments: { ...args },
          })),
        }),
      );
    assert.equal(propose(answer), true);
    assert.equal(propose({ ...answer, line: answer.line + 1 }), false);
    assert.equal(propose(answer, 2), false);
    assert.equal(propose(answer, 0), false);
  });

  it("draws the number of squares it asks about", () => {
    const png = squaresPng(new Set([0, 5, 15]));
    const start = png.indexOf("IDAT") + 4;
    const pixels = inflateSync(png.subarray(start, start + png.readUInt32BE(start - 8)));
    const centre = (i: number) => pixels[((i >> 2) * 64 + 32) * 257 + 1 + (i & 3) * 64 + 32];
    const lit = Array.from({ length: 16 }, (_, i) => i).filter((i) => centre(i) === 255);
    assert.deepEqual(lit, [0, 5, 15]);
    const task = input("vision");
    const answers = Array.from({ length: 9 }, (_, i) =>
      task.accept(result({ kind: "text", text: `${i + 1}\n`, finish: "stop", proposedCalls: [] })),
    );
    assert.equal(answers.filter(Boolean).length, 1);
  });

  it("accepts a match only when it ranks strictly first", () => {
    const task = input("reranking");
    const wins = (scores: number[]) => task.accept(result({ kind: "scores", scores }));
    const oneHot = Array.from({ length: 5 }, (_, i) => wins([0, 0, 0, 0, 0].with(i, 1)));
    assert.equal(oneHot.filter(Boolean).length, 1);
    assert.equal(wins([1, 1, 1, 1, 1]), false);
    const embedding = input("embedding");
    const same = Array.from({ length: 6 }, () => [1, 0]);
    assert.equal(embedding.accept(result({ kind: "embeddings", vectors: same })), false);
  });

  it("runs vision and embedding cells through the harness", async () => {
    const vision = await complete({ route: "vision" }, () => [
      { type: "wait", ms: 5 },
      { type: "text", text: "3" },
      done,
    ]);
    assert.equal(vision.summary.validToolCalls, null);
    const embedding = await complete({ route: "embedding" });
    assert.equal(embedding.summary.failures, 0);
    assert.equal(embedding.summary.firstTokenMs, null);
  });
});

describe("receipts and host", () => {
  const context = {
    subject: { repositoryId: 1, repository: "synthetic/example", revision: "a".repeat(40) },
    actorId: "bench-runner",
    policyVersion: "policy-0",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:01:00.000Z",
  };

  it("binds raw rows to a valid receipt without content", async () => {
    const { rows, receipt } = toReceipt(await complete(), context);
    assert.deepEqual(parseRecord(serializeRecord(receipt)), receipt);
    assert.equal(receipt.artifacts[0]?.digest, sha256(rows));
    assert.equal(receipt.provenance.evidenceClass, "synthetic");
    assert.equal(rows.trimEnd().split("\n").length, 20);
    assert.ok(!rows.includes("sym_"));
  });

  it("does not turn blocked or stopped cells into passes", async () => {
    const reasons = ["hardware_not_authorized"] as const;
    const blocked = toReceipt({ cell, status: "blocked", reasons }, context).receipt;
    assert.deepEqual([blocked.outcome, blocked.reasonCode], ["blocked", reasons[0]]);
    const stopped = toReceipt(await run({}, () => [{ type: "crash" }]), context).receipt;
    assert.deepEqual([stopped.outcome, stopped.reasonCode], ["incomplete", "warmup_failed"]);
  });

  it("reads Linux memory and refuses to guess", () => {
    const text = "MemTotal: 100 kB\nMemAvailable: 40 kB\nSwapTotal: 10 kB\nSwapFree: 7 kB\n";
    assert.deepEqual(parseMeminfo(text), {
      usedBytes: 61440,
      availableBytes: 40960,
      swapUsedBytes: 3072,
    });
    assert.equal(parseMeminfo("MemTotal: 100 kB\n"), null);
    assert.ok(steadyMemory());
  });

  it("plans offline and labels synthetic output", () => {
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const plan = spawnSync(process.execPath, [cli, "plan"], { encoding: "utf8" });
    assert.match(plan.stdout, /"runnable": 0/);
    assert.match(plan.stdout, /hardware_blocked/);
    assert.equal(spawnSync(process.execPath, [cli]).status, 2);
  });
});
