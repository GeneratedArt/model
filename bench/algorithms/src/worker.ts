import { once } from "node:events";
import type { Candidate, TaskReport } from "./evaluate.ts";
import { expectedCollisions } from "./evaluate.ts";
import { tasks } from "./index.ts";
import { Checks } from "./task.ts";
import type { AlgorithmTask } from "./task.ts";

export interface WorkerInput {
  nonce: string;
  task: string;
  candidate: Candidate;
  seeds: readonly number[];
  intent: "varies" | "fixed";
}

export type WorkerOutput = Pick<TaskReport, "outcome" | "checks" | "variation"> & { nonce: string };

const {
  nonce,
  task: id,
  candidate,
  seeds,
  intent,
} = ((await once(process, "message")) as [WorkerInput])[0];

// Taken away before the candidate loads, so that only this file can report.
const send = process.send?.bind(process);
const disconnect = process.disconnect.bind(process);
delete process.send;

async function load(task: AlgorithmTask<unknown>): Promise<unknown> {
  if (candidate.kind === "reference") return task.reference;
  if (candidate.kind === "defect") return task.defects[candidate.name];
  const module = (await import(candidate.url)) as Record<string, unknown>;
  return (module["default"] as Record<string, unknown> | undefined)?.[task.id] ?? module[task.id];
}

const task = (tasks as unknown as AlgorithmTask<unknown>[]).find((t) => t.id === id);
if (!task) throw new Error("unknown task");
const implementation = await load(task);
if (typeof implementation !== "function") throw new Error("candidate does not export this task");

const checks = new Checks();
let crash: string | null = null;
try {
  task.oracle(implementation, checks, seeds);
} catch (error) {
  crash = error instanceof Error ? error.message : "threw a non-error";
}
let variation: TaskReport["variation"] = null;
if (task.sample && crash === null) {
  const { sample } = task;
  const texts = seeds.map((seed) => sample(implementation, seed));
  checks.ok(
    "repeated-seed-identity",
    seeds.every((s, i) => sample(implementation, s) === texts[i]),
  );
  const distinct = new Set(texts).size;
  const judged = intent === "varies";
  // Samples carry far more than 32 bits, so distinct seeds should all differ.
  if (judged)
    checks.ok(
      "varies-with-seed",
      distinct === new Set(seeds).size,
      () => `${distinct} of ${seeds.length}`,
    );
  variation = {
    seeds: seeds.length,
    distinct,
    repeated: seeds.length - distinct,
    expectedRepeats: expectedCollisions(seeds.length, 32),
    judged,
  };
}
checks.ok("does-not-throw", crash === null, () => crash ?? "");
send?.({
  nonce,
  outcome: checks.results.every((r) => r.ok) ? "pass" : "fail",
  checks: checks.results,
  variation,
} satisfies WorkerOutput);
disconnect();
