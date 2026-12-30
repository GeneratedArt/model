import {
  FakeAdapter,
  type FakeStep,
  Gateway,
  type ModelDescriptor,
  VirtualClock,
} from "@generatedart/gateway";
import type { MemoryProbe } from "./host.ts";
import type { Cell, Pinned } from "./matrix.ts";
import type { RunOptions, Session } from "./run.ts";
import { LOOKUP_TOOL } from "./workload.ts";

export interface SyntheticTiming {
  readonly firstTokenMs: number;
  readonly outputTokens: number;
  readonly msPerToken: number;
}

/** The right answer, read straight from the prompt. Stands in for a perfect model. */
export function solveLookup(prompt: string): string {
  const name = /line number of (sym_[a-z]{6})/.exec(prompt)?.[1] ?? "";
  const line = Number(new RegExp(`^(\\d+): ${name}$`, "m").exec(prompt)?.[1]);
  return JSON.stringify({ name, line });
}

/** A plausible count for the prompt the harness sizes for this context. */
const promptTokens = (contextTokens: number) => Math.floor(contextTokens * 0.85);

export const syntheticModel = (cell: Cell): ModelDescriptor => ({
  id: "synthetic",
  adapterId: "fake",
  runtimeName: "synthetic",
  revision: "synthetic",
  weightsDigest: null,
  tokenizer: "words",
  quantization: cell.quantization,
  operations: ["generate", "propose_tool", "inspect_image", "embed", "rerank"],
  routes: [cell.route],
  contextTokens: cell.contextTokens,
  maxOutputTokens: 1024,
  imageTokens: 100,
  maxClassification: "public",
  rights: {
    license: "LicenseRef-synthetic",
    status: "verified",
    permittedPurposes: ["evaluation"],
    basis: null,
    expiresAt: null,
  },
  enabled: true,
});

/** A scripted session on virtual time. It exercises the harness and measures nothing. */
export function syntheticSession(
  cell: Cell,
  clock: VirtualClock,
  timing: SyntheticTiming,
  script?: (call: number, answer: string) => readonly FakeStep[],
  pin?: Pinned,
): Session {
  const steps = (answer: string): FakeStep[] => [
    { type: "wait", ms: timing.firstTokenMs },
    { type: "progress" },
    { type: "wait", ms: (timing.outputTokens - 1) * timing.msPerToken },
    { type: "tool_call", name: LOOKUP_TOOL.name, argumentsJson: answer },
    {
      type: "usage",
      inputTokens: promptTokens(cell.contextTokens),
      outputTokens: timing.outputTokens,
    },
    { type: "done", finish: "stop" },
  ];
  const model = { ...syntheticModel(cell), ...pin };
  return {
    runtimeVersion: null,
    bytesPerToken: 1,
    close: async () => undefined,
    gateway: new Gateway({
      clock,
      models: [model],
      adapters: [
        new FakeAdapter({
          clock,
          concurrency: cell.concurrency,
          script: (call, n) => {
            const answer = solveLookup(call.messages[0]?.content ?? "");
            return script?.(n, answer) ?? steps(answer);
          },
        }),
      ],
      routes: [{ route: cell.route, models: [model.id], fallback: false }],
      tools: [LOOKUP_TOOL],
      policy: () => ({ allow: true, reason: "synthetic", policyVersion: "synthetic" }),
    }),
  };
}

export const steadyMemory: MemoryProbe = async () => ({
  usedBytes: 4e9,
  availableBytes: 12e9,
  swapUsedBytes: 0,
  vram: null,
  unified: false,
});

export function syntheticOptions(timing: SyntheticTiming): RunOptions & { clock: VirtualClock } {
  const clock = new VirtualClock();
  return {
    clock,
    machine: "synthetic",
    evidenceClass: "synthetic",
    open: async (cell) => syntheticSession(cell, clock, timing),
    memory: steadyMemory,
    memoryFloorBytes: 1e9,
  };
}
