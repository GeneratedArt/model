import { runNativeKernels } from "./run-kernels.ts";
import { sculptureFixture } from "./sculpture.ts";

const lanes = (["cpp", "rust"] as const).map(runNativeKernels);
const sculpture = sculptureFixture(2027, 64);
console.log(
  JSON.stringify(
    {
      version: 1,
      evidenceClass: "synthetic",
      lanes,
      sculpture: {
        digest: sculpture.digest,
        instances: sculpture.instances.length,
        meshCount: sculpture.meshCount,
        evidence: sculpture.evidence,
      },
      verifierPeakRssKiB: process.platform === "linux" ? process.resourceUsage().maxRSS : null,
    },
    null,
    2,
  ),
);
if (
  lanes.some(
    (lane) =>
      lane.status === "observed" &&
      lane.runs.some(({ cases }) => cases.some(({ exact }) => !exact)),
  )
)
  process.exitCode = 1;
