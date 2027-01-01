import { performance } from "node:perf_hooks";
import { PORT_FIXTURES, REPLAY } from "../test/fixtures.ts";
import { replayCpuFixtures } from "./cpu-replay.ts";

const fixtures = Object.entries(PORT_FIXTURES).map(([id, graph]) => ({
  id,
  graph,
  samples: REPLAY,
}));
const profiles = (["python", "java"] as const).map((lane) => {
  const start = performance.now();
  const evidence = replayCpuFixtures(fixtures, lane);
  return { ...evidence, elapsedMs: performance.now() - start };
});

console.log(
  JSON.stringify(
    {
      version: 1,
      evidenceClass: "synthetic",
      profiles,
      verifierPeakRssKiB: process.platform === "linux" ? process.resourceUsage().maxRSS : null,
    },
    null,
    2,
  ),
);
if (
  profiles.some(
    (run) =>
      run.status === "blocked" ||
      (run.status === "observed" && run.cases.some(({ matches }) => !matches)),
  )
)
  process.exitCode = 1;
