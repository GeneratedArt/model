#!/usr/bin/env node
import { runHardwarePilot } from "./hardware-pilot.ts";
import { describeHost } from "./host.ts";
import { CANDIDATES, cellId, planMatrix, QUANTIZATIONS } from "./matrix.ts";
import { compare, decideCapacity } from "./report.ts";
import { initialRecommendations } from "./recommendations.ts";
import { runCell } from "./run.ts";
import { syntheticOptions } from "./synthetic.ts";

const USAGE = `Usage: bench <command>
  host       coarse facts about this machine
  plan       every cell for the named candidates, with why it is blocked
  recommend  model and method inventory with its qualification gaps
  qualify <private approval> <4bit|8bit|reference> <seed> <bytes per token>
             run one approved Linux CPU cell with the repository's local gateway
  synthetic  run the harness on virtual time; the output is not a measurement`;

// Nothing on this machine is authorized. Real runs need a reviewed configuration first.
const planned = planMatrix(CANDIDATES, { authorized: false, runtimes: [], canRestart: false });

switch (process.argv[2]) {
  case "host":
    console.log(JSON.stringify(await describeHost(), null, 2));
    break;
  case "plan": {
    const runnable = planned.filter((p) => p.blocked.length === 0).length;
    const reasons: Record<string, number> = {};
    for (const reason of planned.flatMap((p) => p.blocked)) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    const decision = decideCapacity(
      "code",
      planned.map(({ cell, blocked }) => ({ cell, status: "blocked", reasons: blocked })),
      {
        machine: "unnamed",
        contextTokens: 4096,
        memory: "system",
        minAcceptedLow: 0.5,
        maxLatencyP95Ms: 60_000,
        renderBytes: null,
        renderVramBytes: null,
        safetyBytes: 0,
      },
    );
    console.log(
      JSON.stringify({ cells: planned.length, runnable, blocked: reasons, decision }, null, 2),
    );
    break;
  }
  case "recommend":
    console.log(JSON.stringify(initialRecommendations(planned), null, 2));
    break;
  case "qualify": {
    const [profile, precision, seed, bytesPerToken, ...extra] = process.argv.slice(3);
    const arm = QUANTIZATIONS.find((value) => value === precision);
    if (!profile || !arm || !seed || !bytesPerToken || extra.length > 0) {
      console.error(USAGE);
      process.exitCode = 2;
      break;
    }
    const quit = new AbortController();
    const cancel = () => {
      quit.abort();
    };
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      const trial = await runHardwarePilot(
        profile,
        arm,
        Number(seed),
        Number(bytesPerToken),
        quit.signal,
      );
      console.log(JSON.stringify(trial, null, 2));
      if (trial.status !== "TRIAL_COMPLETE") process.exitCode = 1;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
    break;
  }
  case "synthetic": {
    const results = [];
    for (const { cell } of planned.filter(
      ({ cell }) =>
        cell.candidate === "qwen3-coder-30b-a3b" &&
        cell.route === "code" &&
        cell.runtime === "llama.cpp" &&
        cell.quantization === "4bit" &&
        cell.contextTokens === 4096 &&
        cell.phase === "warm",
    )) {
      const options = syntheticOptions({ firstTokenMs: 400, outputTokens: 21, msPerToken: 20 });
      const synthetic = { ...cell, candidate: "synthetic" };
      results.push(
        await options.clock.drive(runCell({ cell: synthetic, pinned: null, blocked: [] }, options)),
      );
    }
    console.log(
      JSON.stringify(
        {
          warning: "SYNTHETIC. Scripted timings that test the harness. Not a measurement.",
          cells: results.map((r) => ({
            cell: cellId(r.cell),
            status: r.status,
            ...(r.status === "complete" ? { summary: r.summary } : {}),
          })),
          comparison: compare(results),
        },
        null,
        2,
      ),
    );
    break;
  }
  default:
    console.error(USAGE);
    process.exitCode = 2;
}
