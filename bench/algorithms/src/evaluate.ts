import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sha256 } from "@generatedart/contracts";
import type { CheckResult } from "./task.ts";
import type { WorkerInput, WorkerOutput } from "./worker.ts";

/** Which implementation to judge. A module exports one function per task ID, or a default map. */
export type Candidate =
  { kind: "reference" } | { kind: "defect"; name: string } | { kind: "module"; url: string };

export interface EvaluateOptions {
  seeds?: readonly number[];
  /** `fixed` states that sameness across seeds is deliberate, so it is reported but not judged. */
  intent?: "varies" | "fixed";
  timeoutMs?: number;
  /** Heap limit of the candidate's process. */
  memoryMb?: number;
  /** Set for private seeds: counterexamples are withheld because they can name a seed. */
  withholdDetails?: boolean;
}

export interface VariationReport {
  seeds: number;
  distinct: number;
  /** Seeds whose samples repeat another's, and what chance alone would give. */
  repeated: number;
  expectedRepeats: number;
  judged: boolean;
}

export interface TaskReport {
  task: string;
  outcome: "pass" | "fail" | "timeout" | "error";
  checks: CheckResult[];
  variation: VariationReport | null;
  /** Identifies the seed set. Guessable for small sets, so add a private nonce as an extra seed. */
  seedDigest: string;
  /** Wall time in this run. Context only, never part of the outcome. */
  elapsedMs: number;
}

export const PUBLIC_SEEDS: readonly number[] = Array.from(
  { length: 32 },
  (_, i) => Math.imul(i, 0x9e3779b1) >>> 0,
);

/** Expected number of colliding pairs among `count` uniform values of `bits` bits. */
export const expectedCollisions = (count: number, bits: number) =>
  (count * (count - 1)) / 2 / 2 ** bits;

/**
 * Judge one candidate in its own process, which is killed at the time limit. A thread would
 * not do: near its heap limit it can hold up its own termination for minutes.
 * The process bounds time and memory. It is not a sandbox: run code you have not read
 * only inside the isolated runner (#17). Its report carries a number the candidate is not given,
 * so a candidate cannot simply send its own verdict. Code that sets out to cheat still shares
 * the oracle's memory and can defeat this.
 */
export async function evaluate(
  task: string,
  candidate: Candidate,
  options: EvaluateOptions = {},
): Promise<TaskReport> {
  const seeds = options.seeds ?? PUBLIC_SEEDS;
  if (new Set(seeds).size < 2 || !seeds.every((s) => Number.isInteger(s) && s >= 0 && s < 2 ** 32))
    throw new RangeError("give at least two different unsigned 32-bit seeds");
  const base = {
    task,
    variation: null,
    seedDigest: sha256(`algorithm-seeds/v1\n${seeds.join(",")}`),
  };
  const failed = (outcome: "timeout" | "error", detail: string, elapsedMs: number): TaskReport => ({
    ...base,
    outcome,
    checks: [{ rule: outcome === "timeout" ? "terminates" : "runs", ok: false, detail }],
    elapsedMs,
  });
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const timeoutMs = options.timeoutMs ?? 20_000;
  const child = fork(new URL("./worker.ts", import.meta.url), [], {
    execArgv: [
      "--disable-warning=ExperimentalWarning",
      `--max-old-space-size=${options.memoryMb ?? 512}`,
    ],
    env: {},
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let log = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-20_000);
  });
  const nonce = randomUUID();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<TaskReport>((resolve) => {
      timer = setTimeout(() => {
        resolve(failed("timeout", `no result in ${timeoutMs} ms`, elapsed()));
      }, timeoutMs);
      child.on("message", (message) => {
        const { nonce: shown, ...result } = message as WorkerOutput;
        if (shown !== nonce) {
          resolve(failed("error", "the candidate sent a message of its own", elapsed()));
          return;
        }
        const checks = options.withholdDetails
          ? result.checks.map((r) => ({ ...r, detail: r.ok ? null : "withheld" }))
          : result.checks;
        resolve({ ...base, ...result, checks, elapsedMs: elapsed() });
      });
      child.once("error", () => {
        resolve(failed("error", "process failed to start", elapsed()));
      });
      // "close" comes after the last of the log, which says why the process ended.
      child.once("close", () => {
        const detail = log.includes("heap out of memory")
          ? "memory limit reached"
          : (/^\w*Error.*$/m.exec(log)?.[0] ?? "process ended without a result");
        // The candidate chose these words, so they can name a seed too.
        resolve(failed("error", options.withholdDetails ? "withheld" : detail, elapsed()));
      });
      const input: WorkerInput = {
        nonce,
        task,
        candidate,
        seeds,
        intent: options.intent ?? "varies",
      };
      child.send(input);
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

/** Evaluate many candidates with a bounded number of processes. Results keep the input order. */
export async function evaluateAll(
  jobs: { task: string; candidate: Candidate; options?: EvaluateOptions }[],
  processes = 4,
): Promise<TaskReport[]> {
  const reports: TaskReport[] = [];
  let next = 0;
  const lane = async () => {
    for (let i = next++; i < jobs.length; i = next++) {
      const job = jobs[i];
      if (job) reports[i] = await evaluate(job.task, job.candidate, job.options);
    }
  };
  await Promise.all(Array.from({ length: processes }, lane));
  return reports;
}
