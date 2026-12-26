#!/usr/bin/env node
/**
 * node bench/algorithms/src/cli.ts                         judge the reference library
 * node bench/algorithms/src/cli.ts --module <file> [--task <id>]   judge your own functions
 * node bench/algorithms/src/cli.ts --contracts             print what a candidate must implement
 * --seeds <file>   JSON array of private seeds, kept outside the repository
 * --fixed          sameness across seeds is deliberate
 *
 * Prints one JSON report. Exit code 0 only when every task passes.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { evaluateAll, tasks } from "./index.ts";
import type { Candidate } from "./index.ts";

const { values } = parseArgs({
  options: {
    module: { type: "string" },
    task: { type: "string" },
    seeds: { type: "string" },
    fixed: { type: "boolean", default: false },
    contracts: { type: "boolean", default: false },
  },
});
const chosen = tasks.filter((t) => values.task === undefined || t.id === values.task);
if (chosen.length === 0) {
  console.error(`Unknown task. Known tasks: ${tasks.map((t) => t.id).join(", ")}`);
  process.exitCode = 2;
} else if (values.contracts) {
  for (const t of chosen) console.log(`${t.id}: ${t.contract}\n`);
} else {
  const candidate: Candidate = values.module
    ? { kind: "module", url: pathToFileURL(resolve(values.module)).href }
    : { kind: "reference" };
  const seeds = values.seeds ? (JSON.parse(readFileSync(values.seeds, "utf8")) as number[]) : null;
  if (
    seeds !== null &&
    (seeds.length < 32 || !seeds.every((s) => Number.isInteger(s) && s >= 0 && s < 2 ** 32))
  ) {
    throw new RangeError("give at least 32 unsigned 32-bit seeds");
  }
  const reports = await evaluateAll(
    chosen.map((t) => ({
      task: t.id,
      candidate,
      options: {
        intent: values.fixed ? "fixed" : "varies",
        ...(seeds ? { seeds, withholdDetails: true } : {}),
      },
    })),
  );
  console.log(
    JSON.stringify(
      {
        evidenceClass: "synthetic",
        runtime: `node ${process.version} ${process.arch}`,
        candidate: candidate.kind,
        reports,
      },
      null,
      2,
    ),
  );
  process.exitCode = reports.every((r) => r.outcome === "pass") ? 0 : 1;
}
