import { BrowserLab, SOFTWARE_WEBGPU_ARGS } from "../../browser/src/index.ts";
import { inspectCheckpoints } from "../../p5/src/checkpoints.ts";
import { pixelStyles } from "../../p5/src/pixels.ts";
import { inspectMaterialStages } from "../../three/src/material-probes.ts";
import { inspectComposition } from "../../vector-output/src/browser-proof.ts";

import { inspectCanvasProfile } from "./browser-profile.ts";

export async function compositionMatrix(mode: "raster" | "screen" = "raster") {
  const started = performance.now();
  const lab = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
  if ("outcome" in lab) return { status: "blocked" as const, reason: lab.reason };
  try {
    const replays = [];
    for (const style of pixelStyles) {
      for (const dpr of [1, 2] as const) {
        const runs = [];
        for (let repeat = 0; repeat < 3; repeat++)
          runs.push(await inspectCheckpoints(lab, style, dpr));
        replays.push({
          style,
          dpr,
          runs,
          pass: runs.every(
            (r) =>
              r.delivered &&
              r.errors.length === 0 &&
              r.inputs.length === 0 &&
              r.rows.every((row) => row.match),
          ),
        });
      }
    }
    const missing = await inspectCheckpoints(lab, "p5", 2, "lost-up");
    const scaled = await inspectCheckpoints(lab, "canvas", 2, "double-scale");
    const vectors = [];
    for (const dpi of [96, 240, 600] as const)
      vectors.push(await inspectComposition(lab, dpi, mode));
    const materials = await inspectMaterialStages(lab);
    const canvasProfile = await inspectCanvasProfile(lab);
    const negatives = {
      lostUp: !missing.delivered && missing.rows.find((row) => !row.match)?.frame === 4,
      doubleScale: scaled.rows.find((row) => !row.match)?.frame === 0,
    };
    const drift =
      replays.some((cell) => !cell.pass) ||
      Object.values(negatives).some((detected) => !detected) ||
      vectors.some((cell) => cell.exact === false || cell.external.length !== 0) ||
      materials.status === "drift" ||
      canvasProfile.status === "drift" ||
      ("external" in materials && materials.external.length !== 0) ||
      ("external" in canvasProfile && canvasProfile.external.length !== 0);
    const incomplete =
      vectors.some((cell) => cell.status === "blocked") ||
      materials.status !== "matched" ||
      canvasProfile.status !== "matched" ||
      materials.compressed.status !== "observed";
    return {
      status: drift ? ("drift" as const) : incomplete ? ("partial" as const) : ("matched" as const),
      browser: lab.version,
      replays,
      vectors,
      materials,
      canvasProfile,
      negatives,
      evidenceClass: "synthetic" as const,
      performance: {
        wallMs: performance.now() - started,
        nodePeakRssKiB: process.resourceUsage().maxRSS,
      },
      reviewerStatus: "pending" as const,
    };
  } finally {
    await lab.close();
  }
}
