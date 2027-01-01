import { structuredDigest } from "../../contracts/src/index.ts";
import { fieldStudy, layerStudies, studyPalette } from "./studies.ts";

const palette = studyPalette("cyclic", 24, 0.18, true);
const settings = { version: 1, width: 64, height: 48, frame: 12, period: 96 } as const;
const runs = [];
let digest: string | null = null;
for (let i = 0; i < 5; i++) {
  const started = performance.now();
  const base = fieldStudy({ ...settings, style: "interference" }, palette, "display-p3");
  const coating = fieldStudy({ ...settings, style: "texture" }, palette, "display-p3");
  const layer = layerStudies(base, coating, 0.42);
  runs.push(performance.now() - started);
  const result = structuredDigest(
    "field-study/v1/benchmark-bytes",
    layer.samples.map(({ bytes }) => bytes),
  );
  if (digest !== null && result !== digest) throw new Error("field_study_replay_drift");
  digest = result;
}
console.log(
  JSON.stringify(
    {
      version: 1,
      settings,
      runs,
      digest,
      processPeakRssKiB: process.resourceUsage().maxRSS,
      evidenceClass: "synthetic",
    },
    null,
    2,
  ),
);
