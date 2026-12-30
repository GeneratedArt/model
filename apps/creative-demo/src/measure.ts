import { performance } from "node:perf_hooks";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { runDemo } from "./pipeline.ts";

/** Fixed synthetic workload. Measurements live outside the deterministic replay packet. */
const measurements = new Map<string, number[]>();
let refused = 0;
let attempted = 0;
for (let run = 0; run < 30; run++) {
  let last = performance.now();
  const authorized = run !== 29;
  try {
    attempted++;
    runDemo(
      { fixture: "gradient-grid", seed: 17, preset: "lagoon" },
      {
        authorize: () => authorized,
        render: (program, frame) => {
          if (!authorized) throw new Error("rendered_denied_fixture");
          return rasterReference(program, frame);
        },
        onStep: (step) => {
          const now = performance.now();
          const samples = measurements.get(step) ?? [];
          samples.push(now - last);
          measurements.set(step, samples);
          last = now;
        },
      },
    );
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "fixture_rights_denied" || authorized)
      throw error;
    refused++;
  }
}
const stages = Object.fromEntries(
  [...measurements].map(([stage, samples]) => {
    samples.sort((a, b) => a - b);
    return [
      stage,
      {
        count: samples.length,
        p50Ms: samples[Math.ceil(samples.length * 0.5) - 1],
        p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
      },
    ];
  }),
);
console.log(
  JSON.stringify(
    {
      evidenceClass: "synthetic",
      fixture: "gradient-grid",
      attempted,
      refused,
      peakRssKiB: process.platform === "linux" ? process.resourceUsage().maxRSS : null,
      stages,
    },
    null,
    2,
  ),
);
