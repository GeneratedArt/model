// node bench/three/src/cli.ts [record]
// Prints what was measured. `record` also rewrites manifests, reference frames and results.
import { writeFileSync } from "node:fs";
import type { ArtworkManifest } from "@generatedart/artwork-manifest";
import { serializeManifest } from "@generatedart/artwork-manifest";
import {
  BrowserLab,
  encodePng,
  SOFTWARE_WEBGPU_ARGS,
  sustainedGrowth,
} from "@generatedart/bench-browser";
import { sha256 } from "@generatedart/contracts";
import { motionPose, swatchColors, transformsPose } from "./expected.ts";
import { FAULTS } from "./faults.ts";
import { compareLandmarks, compareSwatches } from "./measure.ts";
import { runCycles, runScene } from "./run.ts";
import { SCENES, sceneManifest, THREE_VERSION } from "./scenes.ts";
import { runNodeRenderer } from "./webgpu.ts";

const record = process.argv[2] === "record";
const lab = await BrowserLab.launch();
const gpuLab = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
if (!(lab instanceof BrowserLab) || !(gpuLab instanceof BrowserLab)) {
  console.log(JSON.stringify({ outcome: "blocked", reason: "chromium_unavailable" }));
  process.exit(3);
}
const save = (path: string, bytes: string | Uint8Array) => {
  if (record) writeFileSync(new URL(`../${path}`, import.meta.url), bytes);
};
const report: Record<string, unknown> = {
  evidenceClass: "synthetic",
  three: THREE_VERSION,
  browser: `chromium ${lab.version}`,
};
try {
  for (const name of ["transforms", "swatches", "motion"] as const) {
    const run = await runScene(lab, name);
    if (run.outcome !== "completed") throw new Error(`${name}: ${JSON.stringify(run)}`);
    const manifest: ArtworkManifest = sceneManifest(name);
    manifest.runtime.pinnedEnvironment = run.environment;
    if (manifest.reproducibility.class === "bounded-visual") {
      manifest.reproducibility.checkpoints = run.observation.frames.map(
        ({ frame, rgbaDigest }) => ({ frame, rgbaDigest }),
      );
    }
    const { width, height } = SCENES[name];
    const measured: Record<string, unknown> = {};
    for (const [frame, raster] of run.rasters) {
      const encoded = encodePng(raster);
      save(`fixtures/references/${name}-${frame}.png`, encoded);
      manifest.outputs.push({
        name: `frame-${frame}`,
        mediaType: "image/png",
        encodedDigest: sha256(encoded),
        rgbaDigest: run.observation.frames.find((f) => f.frame === frame)?.rgbaDigest ?? null,
        width: raster.width,
        height: raster.height,
        frame,
        environment: run.environment,
      });
      measured[frame] =
        name === "swatches"
          ? compareSwatches(raster, swatchColors())
          : compareLandmarks(
              raster,
              (name === "motion" ? motionPose(width, height, frame) : transformsPose(width, height))
                .landmarks,
            );
    }
    save(`fixtures/manifests/${name}.json`, serializeManifest(manifest));
    report[name] = { environment: run.environment, measured };
  }
  for (const [fault, { scene, request }] of Object.entries(FAULTS)) {
    const run = await runScene(lab, scene, request);
    const raster = run.outcome === "unsupported" ? undefined : run.rasters.get(0);
    if (!raster) throw new Error(`${fault}: no picture`);
    save(`fixtures/references/fault-${fault}.png`, encodePng(raster));
  }
  const cycles = await runCycles(lab, 10);
  report["lifecycle"] = {
    cycles: cycles.length,
    growth: sustainedGrowth(cycles.map((c) => c.gl)),
    first: cycles[0],
    last: cycles.at(-1),
  };
  report["nodeRenderer"] = {};
  for (const [where, on, want] of [
    ["webgl2", lab, "webgl2"],
    ["webgpu", gpuLab, "webgpu"],
    ["webgpu-default-flags", lab, "webgpu"],
  ] as const) {
    const run = await runNodeRenderer(on, want);
    (report["nodeRenderer"] as Record<string, unknown>)[where] =
      run.outcome === "completed"
        ? {
            outcome: run.outcome,
            backend: run.backend,
            swatches: compareSwatches(run.raster, swatchColors()),
          }
        : run;
  }
} finally {
  await Promise.all([lab.close(), gpuLab.close()]);
}
const text = `${JSON.stringify(report, null, 2)}\n`;
save("results/software-chromium.json", text);
if (record) console.log("recorded");
else process.stdout.write(text);
