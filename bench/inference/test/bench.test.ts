import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import {
  type FakeStep,
  Gateway,
  GatewayError,
  type GatewayResult,
  LoopbackAdapter,
  type OperationOutput,
  type Runtime,
} from "@generatedart/gateway";
import { parseRecord, serializeRecord, sha256 } from "@generatedart/contracts";
import {
  type Candidate,
  CANDIDATES,
  type Cell,
  cellId,
  type CapacityNeed,
  type CellResult,
  combineMemory,
  compare,
  configurationId,
  decideCapacity,
  LOOKUP_TOOL,
  makeTask,
  type MemoryReading,
  type MemorySummary,
  parseMeminfo,
  parseVram,
  planMatrix,
  readVram,
  type ReceiptContext,
  runCell,
  type RunOptions,
  type Session,
  solveLookup,
  squaresPng,
  syntheticModel,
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
    runCell(
      { cell: { ...cell, ...overrides }, pinned: null, blocked: [] },
      { ...defaults, open, ...options },
    ),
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

const receiptContext: ReceiptContext = {
  subject: { repositoryId: 1, repository: "synthetic/example", revision: "a".repeat(40) },
  actorId: "bench-runner",
  policyVersion: "policy-0",
  startedAt: "2026-01-01T00:00:00.000Z",
  host: {
    platform: "linux",
    arch: "x64",
    logicalCpus: 1,
    memoryBytes: 16e9,
    memoryKind: "system",
    accelerator: "none",
    vramBytes: null,
  },
  finishedAt: "2026-01-01T00:01:00.000Z",
};

describe("timing on a synthetic clock", () => {
  it("computes time to first token, rates and throughput exactly", async () => {
    const { summary, rows, evidenceClass } = await complete();
    assert.equal(evidenceClass, "synthetic");
    assert.equal(rows.length, 20);
    assert.equal(summary.wallMs, 16_000);
    assert.deepEqual(summary.firstTokenMs, { p50: 400, p95: 400, samples: 20 });
    assert.deepEqual(summary.latencyMs, { p50: 800, p95: 800 });
    assert.equal(summary.prefillTokensPerSecond?.p50, 8702.5);
    assert.equal(summary.decodeTokensPerSecond?.p50, 50);
    assert.equal(summary.acceptedPerHour, 4500);
  });

  it("reports the time to open and the shortest prompt", async () => {
    const defaults = syntheticOptions(timing);
    const { clock } = defaults;
    const script = (n: number, answer: string): FakeStep[] => [
      call(answer),
      { type: "usage", inputTokens: 3500 + n, outputTokens: 5 },
      done,
    ];
    const open = async (c: Cell) => {
      await new Promise<void>((resolve) => clock.after(7000, resolve));
      return syntheticSession(c, clock, timing, script);
    };
    const { summary } = await clock
      .drive(runCell({ cell, pinned: null, blocked: [] }, { ...defaults, open }))
      .then((r) => (assert.ok(r.status === "complete"), r));
    // The three warm-ups come before the first measured prompt.
    assert.deepEqual([summary.openMs, summary.minInputTokens], [7000, 3504]);
  });

  it("scales throughput, not latency, with concurrency", async () => {
    const { summary } = await complete({ concurrency: 4 });
    assert.equal(summary.wallMs, 4000);
    assert.equal(summary.latencyMs.p95, 800);
    assert.equal(summary.acceptedPerHour, 18_000);
  });

  it("excludes exactly three warm-ups, and none from a cold cell", async () => {
    const slowStart = (n: number, answer: string): FakeStep[] => [
      { type: "wait", ms: n <= 3 ? 9000 : 100 },
      call(answer),
      done,
    ];
    assert.equal((await complete({}, slowStart)).summary.latencyMs.p95, 100);
    const cold = await complete({ phase: "cold" }, slowStart);
    assert.equal(cold.summary.latencyMs.p95, 9000);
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

  it("scores a model that only makes invalid calls as zero, not as a lost runtime", async () => {
    const { summary } = await complete({}, () => [
      { type: "wait", ms: 10 },
      call('{"name":"wrong"}'),
      done,
    ]);
    assert.deepEqual([summary.accepted.hits, summary.accepted.total], [0, 20]);
    assert.equal(summary.validToolCalls?.hits, 0);
  });

  it("scores malformed answers as zero, and does not call timeouts a lost runtime", async () => {
    const malformed = () => [{ type: "fail", kind: "malformed" }] as const;
    for (const phase of ["warm", "cold"] as const) {
      assert.equal((await complete({ phase }, malformed)).summary.accepted.hits, 0);
    }
    const slow = () => [{ type: "wait", ms: 9000 }, done] as const;
    const options = { deadlineMs: 1000, seed: 7 };
    const stopped = await run({ phase: "cold" }, slow, options);
    assert.ok(stopped.status === "stopped" && stopped.reason === "unresponsive");
    assert.equal(stopped.seed, 7);
    assert.equal(stopped.rows.length, 20);
  });

  it("does not turn an unmeasurably short run into a rate of zero", async () => {
    const { summary } = await complete({}, (_, answer) => [call(answer), done]);
    assert.equal(summary.wallMs, 0);
    assert.equal(summary.acceptedPerHour, null);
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
    const memory = async (): Promise<MemoryReading> => ({
      usedBytes: 15e9,
      availableBytes: ++reads > 20 ? 5e8 : 2e9,
      swapUsedBytes: 0,
      vram: null,
      unified: false,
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
    const controller = new AbortController();
    const cancelled = await run(
      {},
      (n, answer) => {
        if (n === 8) controller.abort();
        return [call(answer), done];
      },
      { signal: controller.signal },
    );
    assert.ok(cancelled.status === "stopped" && cancelled.reason === "cancelled");
    assert.ok(cancelled.rows.length < 8, "it ended early");
  });

  it("does not believe a synthetic runtime that claims to be real", async () => {
    const defaults = syntheticOptions(timing);
    const { clock } = defaults;
    for (const script of [undefined, () => [{ type: "wait", ms: 10 }, call("{}"), done] as const]) {
      const open = async (c: Cell) => syntheticSession(c, clock, timing, script);
      const claimed = await clock.drive(
        runCell(
          { cell: { ...cell, phase: "cold" }, pinned: null, blocked: [] },
          { ...defaults, evidenceClass: "observed", open },
        ),
      );
      assert.ok(claimed.status !== "blocked" && claimed.evidenceClass === "synthetic");
    }
  });
});

describe("what is not a measurement", () => {
  it("does not score a cell whose requests never reached a model", async () => {
    const defaults = syntheticOptions(timing);
    const { clock } = defaults;
    for (const phase of ["cold", "warm"] as const) {
      // Prompts sized for more tokens than the registered context holds.
      const open = async (c: Cell) => ({
        ...syntheticSession(c, clock, timing),
        bytesPerToken: 10,
      });
      const refused = await clock.drive(
        runCell({ cell: { ...cell, phase }, pinned: null, blocked: [] }, { ...defaults, open }),
      );
      assert.ok(refused.status === "stopped" && refused.reason === "misconfigured");
      assert.equal(toReceipt(refused, receiptContext).receipt.outcome, "incomplete");
    }
  });

  it("does not blame the model for a refused request", async () => {
    for (const error of [
      new GatewayError("overloaded", "queue_full"),
      new GatewayError("adapter_failure", "runtime_rejected_request"),
    ]) {
      const defaults = syntheticOptions(timing);
      const open = async (c: Cell): Promise<Session> => ({
        ...syntheticSession(c, defaults.clock, timing),
        gateway: standIn({ synthetic: true, run: () => Promise.reject(error) }),
      });
      const refused = await defaults.clock.drive(
        runCell(
          { cell: { ...cell, phase: "cold" }, pinned: null, blocked: [] },
          { ...defaults, open },
        ),
      );
      assert.ok(refused.status === "stopped" && refused.reason === "misconfigured");
    }
  });

  it("does not score a model that is not the pinned one", async () => {
    const defaults = syntheticOptions(timing);
    const pinned = { revision: "synthetic", weightsDigest: sha256("other") };
    const wrong = await defaults.clock.drive(runCell({ cell, pinned, blocked: [] }, defaults));
    assert.ok(wrong.status === "stopped" && wrong.reason === "wrong_model");
  });

  it("notices a runtime that dies on the last request", async () => {
    const dies = (n: number, answer: string): FakeStep[] =>
      n < 23 ? [call(answer), done] : [{ type: "fail", kind: "interrupted" }];
    const lost = await run({}, dies);
    assert.ok(lost.status === "stopped" && lost.reason === "runtime_lost");
    const onlyOne = (n: number, answer: string): FakeStep[] =>
      n === 23 ? [{ type: "fail", kind: "interrupted" }] : [call(answer), done];
    assert.equal((await complete({}, onlyOne)).summary.failures, 1);
  });

  it("does not let failures improve latency", async () => {
    const failing = (count: number) =>
      complete({}, (n, answer) =>
        n > 3 && n <= 3 + count
          ? [
              { type: "wait", ms: 5000 },
              { type: "fail", kind: "transient" },
            ]
          : [{ type: "wait", ms: 10 }, call(answer), done],
      );
    assert.deepEqual((await failing(1)).summary.latencyMs, { p50: 10, p95: 10 });
    const two = await failing(2);
    assert.deepEqual(two.summary.latencyMs, { p50: 10, p95: null });
    assert.equal(compare([two])[0]?.excluded[0]?.reason, "too_many_failures");
  });

  it("includes queueing when the runtime has fewer slots than the cell", async () => {
    const defaults = syntheticOptions(timing);
    const { clock } = defaults;
    const open = async (c: Cell) => syntheticSession({ ...c, concurrency: 1 }, clock, timing);
    const queued = await clock.drive(
      runCell(
        { cell: { ...cell, concurrency: 4 }, pinned: null, blocked: [] },
        { ...defaults, open },
      ),
    );
    assert.ok(queued.status === "complete");
    assert.equal(queued.summary.latencyMs.p50, 3200);
  });
});

describe("memory", () => {
  const reading = (overrides: Partial<MemoryReading> = {}): MemoryReading => ({
    usedBytes: 4e9,
    availableBytes: 12e9,
    swapUsedBytes: 0,
    vram: null,
    unified: false,
    ...overrides,
  });

  it("sees swap that grew while the model loaded", async () => {
    const defaults = syntheticOptions(timing);
    let loaded = false;
    const swapped = await defaults.clock.drive(
      runCell(
        { cell, pinned: null, blocked: [] },
        {
          ...defaults,
          open: async (c, signal) => {
            loaded = true;
            return defaults.open(c, signal);
          },
          memory: async () => reading({ swapUsedBytes: loaded ? 8e9 : 0 }),
        },
      ),
    );
    assert.ok(swapped.status === "complete");
    assert.equal(swapped.summary.memory?.swapGrowthBytes, 8e9);
  });

  it("keeps the peak and the low point, wherever in the run they were", async () => {
    let n = 0;
    const memory = async () =>
      ++n === 4 ? reading({ usedBytes: 11e9, availableBytes: 3e9 }) : reading({ usedBytes: 4e9 });
    const { summary } = await complete({}, undefined, { memory });
    assert.deepEqual(
      [summary.memory?.peakUsedBytes, summary.memory?.minAvailableBytes],
      [11e9, 3e9],
    );
  });

  it("stops loading at the memory floor, and does not wait for ever", async () => {
    const seen = { closed: 0, aborted: false };
    for (const [obeys, expected] of [
      [true, 250],
      [false, 30_250],
    ] as const) {
      const { clock, ...defaults } = syntheticOptions(timing);
      let n = 0;
      const open = (c: Cell, signal: AbortSignal) =>
        new Promise<Session>((resolve, reject) => {
          const session = { ...syntheticSession(c, clock, timing) };
          session.close = async () => {
            seen.closed++;
          };
          clock.after(600_000, () => {
            resolve(session);
          });
          signal.addEventListener("abort", () => {
            seen.aborted = true;
            if (obeys) reject(new Error("stopped loading"));
          });
        });
      const memory = async () => reading({ availableBytes: ++n > 1 ? 1 : 12e9 });
      const stopped = await clock.drive(
        runCell({ cell, pinned: null, blocked: [] }, { ...defaults, clock, open, memory }),
      );
      assert.ok(stopped.status === "stopped" && stopped.reason === "memory_floor");
      assert.deepEqual([clock.now(), stopped.closed, seen.aborted], [expected, false, true]);
      seen.aborted = false;
      // The session that arrives long after is closed. One that was given up never arrives.
      if (!obeys) {
        await clock.drive(new Promise<void>((resolve) => clock.after(600_000, resolve)));
        assert.equal(seen.closed, 1);
      }
    }
  });

  it("reports swap as unknown when one reading lacks it", async () => {
    let n = 0;
    const memory = async () => reading({ swapUsedBytes: ++n === 3 ? null : 0 });
    const measured = await complete({}, undefined, { memory });
    assert.equal(measured.summary.memory?.swapGrowthBytes, null);
  });

  it("does not add up free memory across accelerators", async () => {
    const vram = [
      { usedBytes: 20e9, totalBytes: 24e9 },
      { usedBytes: 19e9, totalBytes: 24e9 },
    ];
    const memory = async () => reading({ vram });
    const measured = await complete({}, undefined, { memory });
    assert.equal(measured.summary.memory?.kind, "discrete");
    assert.equal(measured.summary.memory.peakVramBytes, 39e9);
    assert.equal(measured.summary.memory.minAvailableVramBytes, 4e9);
  });

  it("does not mistake an accelerator it cannot read for none", async () => {
    // A command that exists nowhere, so only the device paths decide.
    const absent = "no-such-smi";
    assert.equal(await readVram(() => false, absent), "none");
    assert.equal(await readVram((path) => path === "/dev/kfd", absent), "unreadable");
    assert.equal(await readVram(() => false, "false"), "unreadable", "it exists and fails");
    assert.deepEqual(parseVram("24576, 1024\n24576, 0\n"), [
      { totalBytes: 24576 * 1024 ** 2, usedBytes: 1024 ** 3 },
      { totalBytes: 24576 * 1024 ** 2, usedBytes: 0 },
    ]);
    for (const text of ["", "24576, [N/A]", "24576,", "24576, 1\nerror"]) {
      assert.equal(parseVram(text), null, text);
    }
  });

  it("applies the floor to the last reading", async () => {
    let finished = false;
    const script = (n: number, answer: string): FakeStep[] => {
      finished = n === 23;
      return [call(answer), done];
    };
    const memory = async () => reading({ availableBytes: finished ? 1 : 12e9 });
    const breached = await run({}, script, { memory });
    assert.ok(breached.status === "stopped" && breached.reason === "memory_floor");
  });

  it("reports memory as unknown after a failed or inconsistent reading", async () => {
    for (const bad of [
      () => Promise.reject(new Error("probe")),
      () => Promise.resolve(null),
      () => Promise.resolve(reading({ vram: [{ usedBytes: 1, totalBytes: 2 }] })),
    ]) {
      let n = 0;
      const memory = () => (++n === 5 ? bad() : Promise.resolve(reading()));
      const measured = await complete({}, undefined, { memory, memoryFloorBytes: 0 });
      assert.equal(measured.summary.memory, null);
      assert.equal(compare([measured])[0]?.excluded[0]?.reason, "memory_not_measured");
    }
  });

  it("does not run on when nothing enforces the floor", async () => {
    let opened = 0;
    for (const [readable, value, reason] of [
      [0, null, "memory_unreadable"],
      [0, reading({ availableBytes: 1 }), "low_memory_at_start"],
      [4, null, "memory_unreadable"],
    ] as const) {
      let n = 0;
      const memory = async () => (n++ < readable ? reading() : value);
      const defaults = syntheticOptions(timing);
      const open: RunOptions["open"] = (c, signal) => {
        opened++;
        return defaults.open(c, signal);
      };
      const stopped = await defaults.clock.drive(
        runCell({ cell, pinned: null, blocked: [] }, { ...defaults, open, memory }),
      );
      assert.ok(stopped.status === "stopped" && stopped.reason === reason);
    }
    assert.equal(opened, 1, "nothing is loaded when the first reading already rules it out");
  });

  it("keeps the measurements when the runtime does not shut down, and says so", async () => {
    const defaults = syntheticOptions(timing);
    const planned = { cell, pinned: null, blocked: [] };
    for (const close of [
      () => Promise.reject(new Error("still running")),
      () => {
        throw new Error("still running");
      },
      () => new Promise<void>(() => undefined),
    ]) {
      const open = async (c: Cell) => ({ ...syntheticSession(c, defaults.clock, timing), close });
      const kept = await defaults.clock.drive(runCell(planned, { ...defaults, open }));
      assert.ok(kept.status === "complete" && kept.rows.length === 20);
      assert.equal(kept.closed, false);
    }
    const open = () => Promise.reject(new Error("half started"));
    const failed = await defaults.clock.drive(runCell(planned, { ...defaults, open }));
    assert.ok(failed.status === "stopped" && !failed.closed);
    assert.equal((await complete()).closed, true);
  });

  it("closes the runtime when a request fails in an unexpected way", async () => {
    const defaults = syntheticOptions(timing);
    let closed = false;
    const open = async (c: Cell) => {
      const session = syntheticSession(c, defaults.clock, timing);
      return {
        ...session,
        gateway: { synthetic: true, run: () => Promise.reject(new Error("bug")) } as never,
        close: async () => {
          closed = true;
        },
      };
    };
    await assert.rejects(
      defaults.clock.drive(runCell({ cell, pinned: null, blocked: [] }, { ...defaults, open })),
    );
    assert.equal(closed, true);
  });
});

const standIn = (parts: Pick<Gateway, "synthetic" | "run">) => parts as Gateway;

/** A gateway that does not admit to being synthetic, to exercise the rules for real runs. */
function disguised(
  c: Cell,
  options: ReturnType<typeof syntheticOptions>,
  { runtime, ...model }: Partial<GatewayResult["model"] & Pick<GatewayResult, "runtime">>,
  script?: (call: number, answer: string) => readonly FakeStep[],
) {
  const session = syntheticSession(c, options.clock, timing, script);
  const gateway = standIn({
    synthetic: false,
    run: async (...args: Parameters<Gateway["run"]>) => {
      const answered = await session.gateway.run(...args);
      return {
        ...answered,
        runtime: runtime ?? c.runtime,
        model: { ...answered.model, ...model },
      };
    },
  });
  return { ...session, gateway };
}

describe("the planned model and prompts", () => {
  const pinned = { revision: "r1", weightsDigest: sha256("weights") };
  const observedRun = async (
    model: Parameters<typeof disguised>[2],
    pin: typeof pinned | null = pinned,
  ) => {
    const defaults = syntheticOptions(timing);
    const outcome = await defaults.clock.drive(
      runCell(
        { cell, pinned: pin, blocked: [] },
        {
          ...defaults,
          evidenceClass: "observed",
          open: async (c) => disguised(c, defaults, model),
        },
      ),
    );
    return outcome.status === "stopped" ? outcome.reason : outcome.status;
  };

  it("measures only the pinned model on the planned runtime", async () => {
    const right = { ...pinned, runtime: "llama.cpp" };
    assert.equal(await observedRun(right), "complete");
    assert.equal(await observedRun({ ...right, revision: "r2" }), "wrong_model");
    assert.equal(await observedRun({ ...right, weightsDigest: null }), "wrong_model");
    assert.equal(await observedRun({ ...right, runtime: "vllm" }), "wrong_model");
    assert.equal(await observedRun(right, null), "wrong_model");
  });

  it("accepts the planned runtime through the real adapter, whatever the model is called", async () => {
    // A scripted server on 127.0.0.1. No runtime or model is involved.
    const server = createServer((incoming, response) => {
      let text = "";
      incoming.setEncoding("utf8").on("data", (part: string) => (text += part));
      incoming.on("end", () => {
        const { model, messages } = JSON.parse(text) as {
          model: string;
          messages: { content: string }[];
        };
        const fn = { name: LOOKUP_TOOL.name, arguments: solveLookup(messages[0]!.content) };
        const delta = { tool_calls: [{ index: 0, function: fn }] };
        const usage = { prompt_tokens: 3600, completion_tokens: 9 };
        const chunk = { model, choices: [{ delta, finish_reason: "tool_calls" }], usage };
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const runOn = (runtime: Runtime) => {
        const { clock: _, ...defaults } = syntheticOptions(timing);
        const open = async (c: Cell): Promise<Session> => ({
          runtimeVersion: null,
          bytesPerToken: 0.7,
          close: async () => undefined,
          gateway: new Gateway({
            models: [
              {
                ...syntheticModel(c),
                ...pinned,
                adapterId: "local",
                runtimeName: "org/some-model:4bit",
              },
            ],
            adapters: [
              new LoopbackAdapter({
                id: "local",
                runtime,
                origin: `http://127.0.0.1:${port}`,
                attestedLocal: true,
              }),
            ],
            routes: [{ route: c.route, models: ["synthetic"], fallback: false }],
            tools: [LOOKUP_TOOL],
            policy: () => ({ allow: true, reason: "synthetic", policyVersion: "p" }),
          }),
        });
        return runCell(
          { cell: { ...cell, runtime: "mlx-lm" }, pinned, blocked: [] },
          { ...defaults, evidenceClass: "observed", open },
        );
      };
      const right = await runOn("mlx-lm");
      assert.ok(right.status === "complete");
      assert.equal(right.summary.accepted.hits, 20);
      const wrong = await runOn("ollama");
      assert.ok(wrong.status === "stopped" && wrong.reason === "wrong_model");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("stops when prompts do not fill the context the cell is about", async () => {
    const short = (_: number, answer: string): FakeStep[] => [
      call(answer),
      { type: "usage", inputTokens: 300, outputTokens: 5 },
      done,
    ];
    const stopped = await run({ phase: "cold" }, short);
    assert.ok(stopped.status === "stopped" && stopped.reason === "misconfigured");
  });

  it("shares no prompt between cells or runs, and can repeat a run", async () => {
    const prompts = async (overrides: Partial<Cell>, seed?: number) => {
      const seen: string[] = [];
      const defaults = syntheticOptions(timing);
      const open = async (c: Cell) => {
        const session = syntheticSession(c, defaults.clock, timing);
        const gateway = standIn({
          synthetic: true,
          run: (...args: Parameters<Gateway["run"]>) => {
            const { input } = args[0];
            if (input.operation === "propose_tool") seen.push(input.messages[0]!.content);
            return session.gateway.run(...args);
          },
        });
        return { ...session, gateway };
      };
      await defaults.clock.drive(
        runCell(
          { cell: { ...cell, ...overrides }, pinned: null, blocked: [] },
          { ...defaults, open, ...(seed === undefined ? {} : { seed }) },
        ),
      );
      return seen;
    };
    const one = await prompts({}, 7);
    assert.equal(new Set(one).size, 23);
    assert.deepEqual(await prompts({}, 7), one);
    const others = [...(await prompts({ quantization: "8bit" }, 7)), ...(await prompts({}))];
    assert.ok(others.every((prompt) => !one.includes(prompt)));
  });

  it("reports the one cold request apart from the warm ones after it", async () => {
    const slowStart = (n: number, answer: string): FakeStep[] => [
      { type: "wait", ms: n === 1 ? 60_000 : 100 },
      call(answer),
      done,
    ];
    const cold = await complete({ phase: "cold" }, slowStart);
    assert.deepEqual(cold.summary.latencyMs, { p50: 100, p95: 100 });
    assert.equal(cold.summary.firstRequestMs, 60_000);
    // Compared by the cold request, a steadier configuration wins.
    const steady = await complete({ phase: "cold", quantization: "8bit" }, (_, answer) => [
      { type: "wait", ms: 200 },
      call(answer),
      done,
    ]);
    const [comparison] = compare([cold, steady]);
    assert.deepEqual(comparison?.pareto, [cellId(steady.cell)]);
  });

  it("aborts what is running when the cell stops, and after an unexpected error", async () => {
    const hangs = await run({ concurrency: 2 }, (n, answer) => {
      if (n === 6) return [{ type: "hang" }];
      return n > 6 ? [{ type: "fail", kind: "unavailable" }] : [call(answer), done];
    });
    assert.ok(hangs.status === "stopped" && hangs.reason === "runtime_lost");
    assert.ok(hangs.rows.some((row) => row.outcome === "cancelled"));

    const defaults = syntheticOptions(timing);
    let calls = 0;
    const open = async (c: Cell) => {
      const session = syntheticSession(c, defaults.clock, timing);
      const gateway = standIn({
        synthetic: true,
        run: (...args: Parameters<Gateway["run"]>) =>
          ++calls === 5 ? Promise.reject(new Error("bug")) : session.gateway.run(...args),
      });
      return { ...session, gateway };
    };
    await assert.rejects(
      defaults.clock.drive(
        runCell(
          { cell: { ...cell, concurrency: 2 }, pinned: null, blocked: [] },
          { ...defaults, open },
        ),
      ),
      /bug/,
    );
    assert.ok(calls <= 6, String(calls));
  });

  it("refuses an unusable memory floor", async () => {
    await assert.rejects(run({}, undefined, { memoryFloorBytes: NaN }), RangeError);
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
    // Nine candidate and route pairs.
    assert.equal(planned.length, 9 * 4 * 3 * 3 * 3 * 2);
    assert.equal(new Set(planned.map((p) => cellId(p.cell))).size, planned.length);
    const shader = planned.filter((p) => p.cell.route === "shader");
    assert.ok(shader.every((p) => p.blocked.includes("same_workload_as_first_route")));
    assert.ok(planned.every((p) => p.blocked.includes("model_not_frozen")));
  });

  it("runs only what is authorized, approved, installed and supported", () => {
    const host = { authorized: true, runtimes: ["llama.cpp"], canRestart: false } as const;
    const runnable = planMatrix([frozen], host).filter((p) => p.blocked.length === 0);
    // One runtime, one quantization, two contexts, three concurrencies, warm only.
    assert.equal(runnable.length, 6);
    assert.ok(runnable.every((p) => p.cell.contextTokens <= 16384 && p.cell.phase === "warm"));
    assert.deepEqual(runnable[0]?.pinned, { revision: "r1", weightsDigest: sha256("synthetic") });
    const unauthorized = planMatrix([frozen], { ...host, authorized: false });
    assert.ok(unauthorized.every((p) => p.blocked.includes("hardware_not_authorized")));
  });

  it("names a missing licence and an unsupported runtime", () => {
    const host = {
      authorized: true,
      runtimes: ["llama.cpp", "vllm"],
      canRestart: true,
    } as const;
    const unlicensed = planMatrix([{ ...frozen, license: null }], host);
    assert.ok(unlicensed.every((p) => p.blocked.includes("model_not_frozen")));
    const onVllm = planMatrix([frozen], host).filter((p) => p.cell.runtime === "vllm");
    assert.ok(onVllm.every((p) => p.blocked.includes("runtime_not_supported")));
  });

  it("does not run a blocked cell", async () => {
    const outcome = await runCell(
      { cell, pinned: null, blocked: ["hardware_not_authorized"] },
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
  const memory = (overrides: Partial<MemorySummary>): MemorySummary => ({
    kind: "system",
    peakUsedBytes: 4e9,
    minAvailableBytes: 12e9,
    peakVramBytes: null,
    minAvailableVramBytes: null,
    swapGrowthBytes: 0,
    ...overrides,
  });
  const need: CapacityNeed = {
    machine: "synthetic",
    contextTokens: 4096,
    memory: "system",
    minAcceptedLow: 0.5,
    maxLatencyP95Ms: 1000,
    renderBytes: 2e9,
    renderVramBytes: null,
    safetyBytes: 1e9,
  };

  it("keeps machines apart", async () => {
    const base = await complete();
    const here = observed(base, {});
    const there = {
      ...observed(
        base,
        {},
        { latencyMs: { p50: 1, p95: 1 }, memory: memory({ peakUsedBytes: 1 }) },
      ),
      machine: "other",
    };
    const absent: CellResult = {
      cell: { ...cell, candidate: "absent" },
      status: "blocked",
      reasons: ["weights_not_approved"],
    };
    const groups = compare([here, there, absent]);
    assert.deepEqual(
      groups.map((g) => [g.condition.split("/").at(-1), g.pareto.length, g.excluded.length]),
      [
        ["other", 1, 1],
        ["synthetic", 1, 1],
      ],
    );
    const ask = (machine: string) => decideCapacity("code", [there], { ...need, machine }).status;
    assert.deepEqual([ask("other"), ask("synthetic")], ["decided", "hardware_blocked"]);
    await assert.rejects(run({}, undefined, { machine: "" }), RangeError);
  });

  it("never ranks unified memory against VRAM", async () => {
    const base = await complete();
    const mac = memory({ kind: "unified", peakUsedBytes: 12e9 });
    const cuda = memory({
      kind: "discrete",
      peakUsedBytes: 5e9,
      peakVramBytes: 10e9,
      minAvailableVramBytes: 14e9,
    });
    const [comparison] = compare([
      observed(base, { candidate: "mac" }, { memory: mac }),
      observed(base, { candidate: "cuda" }, { memory: cuda }),
    ]);
    assert.equal(comparison?.pareto.length, 2);
  });

  it("needs spare VRAM for rendering on a discrete accelerator", async () => {
    const base = await complete();
    const cell = (spare: number) =>
      observed(
        base,
        {},
        {
          memory: memory({
            kind: "discrete",
            minAvailableBytes: 100e9,
            peakVramBytes: 24e9 - spare,
            minAvailableVramBytes: spare,
          }),
        },
      );
    const ask = { ...need, memory: "discrete", renderVramBytes: 8e9 } as const;
    assert.equal(decideCapacity("code", [cell(0)], ask).status, "no_qualifying_cell");
    assert.equal(decideCapacity("code", [cell(9e9)], ask).status, "decided");
    assert.deepEqual(decideCapacity("code", [cell(9e9)], { ...ask, renderVramBytes: null }), {
      status: "hardware_blocked",
      reason: "render_memory_not_measured",
    });
    assert.equal(decideCapacity("code", [cell(9e9)], need).status, "hardware_blocked");
  });

  it("qualifies only complete, warm, identified and fast enough cells", async () => {
    const base = await complete();
    const good = observed(base, {});
    const status = (...results: CellResult[]) => decideCapacity("code", results, need).status;
    assert.equal(status(good), "decided");
    assert.equal(status({ ...good, declaredModel: null }), "hardware_blocked");
    assert.equal(status(observed(base, { phase: "cold" })), "hardware_blocked");
    const slow = (p95: number | null) => observed(base, {}, { latencyMs: { p50: 1, p95 } });
    assert.equal(status(slow(null)), "no_qualifying_cell");
    assert.equal(status(slow(1001)), "no_qualifying_cell");
    const uncounted = observed(base, {}, { minInputTokens: null });
    assert.equal(status(uncounted), "no_qualifying_cell");
    for (const [reason, expected] of [
      ["memory_floor", "no_qualifying_cell"],
      ["runtime_lost", "no_qualifying_cell"],
      ["unresponsive", "no_qualifying_cell"],
      ["warmup_failed", "no_qualifying_cell"],
      ["runtime_not_started", "no_qualifying_cell"],
      ["cancelled", "decided"],
      ["low_memory_at_start", "decided"],
      ["misconfigured", "decided"],
    ] as const) {
      const earlier = {
        cell: good.cell,
        status: "stopped",
        pinned: good.pinned,
        machine: "synthetic",
        evidenceClass: "observed",
        reason,
        seed: 1,
        rows: [],
        closed: true,
      } as const;
      assert.equal(status(earlier, good), expected, reason);
      const cold = { ...earlier, cell: { ...earlier.cell, phase: "cold" } } as const;
      assert.equal(status(cold, good), expected, `${reason} when cold`);
      const elsewhere = { ...earlier, cell: { ...earlier.cell, concurrency: 4 } };
      assert.equal(status(elsewhere, good), "decided", "another configuration");
      assert.equal(status({ ...earlier, machine: "other" }, good), "decided");
      const simulated = { ...earlier, evidenceClass: "synthetic" } as const;
      assert.equal(status(simulated, good), "decided", "a simulated crash is not evidence");
    }
  });

  it("does not let one good run hide the others", async () => {
    const base = await complete();
    const good = observed(base, {});
    const ask = (results: CellResult[], change = {}) =>
      decideCapacity("code", results, { ...need, ...change }).status;
    for (const bad of [
      observed(base, {}, { accepted: wilson(0, 20) }),
      // Without one answer, not even the model that answered is known.
      { ...observed(base, {}, { accepted: wilson(0, 20) }), declaredModel: null },
      observed(base, {}, { latencyMs: { p50: 1, p95: 1001 } }),
      observed(base, {}, { memory: null }),
    ]) {
      assert.equal(ask([bad, bad, bad, good]), "no_qualifying_cell");
      assert.equal(ask([good, bad]), "no_qualifying_cell");
      assert.equal(ask([good, { ...bad, machine: "other" }]), "decided");
    }
    assert.equal(ask([good, good]), "decided");
    const none = observed(base, {}, { accepted: wilson(0, 20) });
    assert.equal(ask([none], { minAcceptedLow: 0 }), "no_qualifying_cell");
  });

  it("compares a repeated configuration by its worst run", async () => {
    const base = await complete();
    const perHour = (candidate: string, acceptedPerHour: number, peakUsedBytes: number) =>
      observed(base, { candidate }, { acceptedPerHour, memory: memory({ peakUsedBytes }) });
    const steady = perHour("steady", 500, 5e9);
    const lucky = [perHour("lucky", 900, 1e9), perHour("lucky", 100, 9e9)];
    const decision = decideCapacity("code", [...lucky, steady], need);
    assert.ok(decision.status === "decided");
    const name = cellId(steady.cell);
    assert.deepEqual([decision.minimum, decision.pilot, decision.scale], [name, name, name]);
  });

  it("tells two revisions of one cell apart", async () => {
    const base = await complete();
    const at = (revision: string, peakUsedBytes: number) => ({
      ...observed(base, {}, { memory: memory({ peakUsedBytes }) }),
      pinned: { revision, weightsDigest: sha256(revision) },
    });
    const [old, current] = [at("r1", 5e9), at("r2", 4e9)];
    const [comparison] = compare([old, current]);
    assert.deepEqual(comparison?.pareto, [configurationId(current)]);
    assert.deepEqual(comparison.dominated, [configurationId(old)]);
    assert.notEqual(configurationId(old), configurationId(current));
    const crashed: CellResult = {
      cell: old.cell,
      status: "stopped",
      pinned: old.pinned,
      machine: "synthetic",
      evidenceClass: "observed",
      reason: "runtime_lost",
      seed: 1,
      rows: [],
      closed: true,
    };
    const decision = decideCapacity("code", [old, crashed, current], need);
    assert.ok(decision.status === "decided" && decision.minimum === configurationId(current));
  });

  it("chooses the minimum by the memory that holds the model", async () => {
    const base = await complete();
    const on = (candidate: string, peakUsedBytes: number, peakVramBytes: number) =>
      observed(
        base,
        { candidate },
        {
          memory: memory({
            kind: "discrete",
            peakUsedBytes,
            peakVramBytes,
            minAvailableVramBytes: 14e9,
          }),
        },
      );
    const small = on("small", 9e9, 5e9);
    const ask = { ...need, memory: "discrete", renderVramBytes: 8e9 } as const;
    const decision = decideCapacity("code", [small, on("large", 1e9, 10e9)], ask);
    assert.ok(decision.status === "decided");
    assert.equal(decision.minimum, cellId(small.cell));
    // 8 GB for the render and 1 GB of safety fit in 14 GB. 14 GB and 1 GB do not.
    const tight = { ...ask, renderVramBytes: 14e9 };
    assert.equal(decideCapacity("code", [small], tight).status, "no_qualifying_cell");
  });

  it("never recommends a cell without one accepted answer", async () => {
    const useless = observed(await complete(), {}, { accepted: wilson(0, 20) });
    assert.equal(compare([useless])[0]?.excluded[0]?.reason, "nothing_accepted");
  });

  it("does not answer for one context size with another", async () => {
    const base = observed(await complete(), {});
    const status = (contextTokens: number) =>
      decideCapacity("code", [base], { ...need, contextTokens }).status;
    assert.deepEqual([status(4096), status(32768)], ["decided", "hardware_blocked"]);
  });

  it("lists blocked and incomplete cells instead of scoring them", async () => {
    const base = await complete();
    const [comparison] = compare([
      observed(base, { candidate: "fast" }, { latencyMs: { p50: 1, p95: 1 } }),
      observed(base, { candidate: "small" }, { memory: memory({ peakUsedBytes: 1e9 }) }),
      observed(base, { candidate: "worse" }, { memory: memory({ peakUsedBytes: 5e9 }) }),
      observed(base, { candidate: "unmeasured" }, { memory: null }),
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
        ["unmeasured", "memory_not_measured"],
        ["absent", "weights_not_approved"],
      ],
    );
  });

  it("never compares synthetic with observed cells", async () => {
    const base = await complete();
    const conditions = compare([base, observed(base, {})]).map((c) => c.condition);
    assert.deepEqual(conditions, [
      "observed/code/4096ctx/c1/warm/synthetic",
      "synthetic/code/4096ctx/c1/warm/synthetic",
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
    const four = observed(
      base,
      { concurrency: 4 },
      { acceptedPerHour: 9000, memory: memory({ peakUsedBytes: 6e9 }) },
    );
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
    const swapping = observed(base, {}, { memory: memory({ swapGrowthBytes: 1 }) });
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
  it("binds raw rows to a valid receipt without content", async () => {
    const { files, receipt } = toReceipt(await complete(), receiptContext);
    const [about = "", rows = ""] = files.map((f) => f.content);
    // Everything needed to say what ran, without the files' names or the cell's hash.
    const described = JSON.parse(about) as Record<string, object>;
    assert.deepEqual(Object.keys(described).sort(), [
      "cell",
      "closed",
      "declaredModel",
      "evidenceClass",
      "host",
      "machine",
      "pinned",
      "runtimeVersion",
      "seed",
      "status",
      "summary",
    ]);
    assert.deepEqual(parseRecord(serializeRecord(receipt)), receipt);
    assert.deepEqual(
      receipt.artifacts.map((a) => [a.name, a.digest]),
      [
        ["result.json", sha256(about)],
        ["rows.jsonl", sha256(rows)],
      ],
    );
    assert.equal(receipt.provenance.evidenceClass, "synthetic");
    assert.equal(rows.trimEnd().split("\n").length, 20);
    assert.ok(!rows.includes("sym_"));
  });

  it("does not turn blocked or stopped cells into passes", async () => {
    const reasons = ["hardware_not_authorized"] as const;
    const blocked = toReceipt({ cell, status: "blocked", reasons }, receiptContext).receipt;
    assert.deepEqual([blocked.outcome, blocked.reasonCode], ["blocked", reasons[0]]);
    const stopped = toReceipt(await run({}, () => [{ type: "crash" }]), receiptContext).receipt;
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
    assert.equal(combineMemory(text, "none")?.vram, null);
    assert.equal(combineMemory(text, [])?.vram?.length, 0);
    assert.equal(combineMemory(text, "unreadable"), null);
    assert.equal(combineMemory("", "none"), null);
  });

  it("plans offline and labels synthetic output", () => {
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const plan = spawnSync(process.execPath, [cli, "plan"], { encoding: "utf8" });
    assert.match(plan.stdout, /"runnable": 0/);
    assert.match(plan.stdout, /hardware_blocked/);
    assert.equal(spawnSync(process.execPath, [cli]).status, 2);
  });
});
