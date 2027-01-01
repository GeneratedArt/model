import { readFileSync } from "node:fs";
import { structuredDigest } from "@generatedart/contracts";
import { adapterClass, type BrowserLab } from "@generatedart/bench-browser";
import { sceneFiles, THREE_VERSION } from "./scenes.ts";

type Pixel = [number, number, number, number];
export interface StageSamples {
  litPixels: [Pixel, Pixel];
  withoutShadow: Pixel;
  mip: Pixel;
  unfiltered: Pixel;
  before: Pixel;
  after: Pixel;
  dark: Pixel;
  environment: Pixel;
}
const matches = (seen: Pixel, wanted: Pixel) =>
  seen.every((channel, i) => Math.abs(channel - (wanted[i] ?? NaN)) <= 1);

/** Arithmetic references are in target-linear RGB; PBR and shadow checks use directional relations. */
export function judgeMaterialStages(sample: StageSamples) {
  const [shaded, lit] = sample.litPixels;
  return {
    shadow:
      lit[0] - shaded[0] >= 16 &&
      sample.withoutShadow[0] - shaded[0] >= 16 &&
      Math.abs(sample.withoutShadow[0] - lit[0]) <= 2,
    mipmap:
      matches(sample.mip, [128, 0, 128, 255]) &&
      (matches(sample.unfiltered, [255, 0, 0, 255]) ||
        matches(sample.unfiltered, [0, 0, 255, 255])),
    postprocess:
      matches(sample.before, [51, 102, 153, 255]) && matches(sample.after, [77, 51, 153, 255]),
    environment:
      matches(sample.dark, [0, 0, 0, 255]) &&
      sample.environment[0] >= 32 &&
      Math.abs(sample.environment[0] - sample.environment[2]) <= 2,
  };
}

export async function inspectMaterialStages(lab: BrowserLab) {
  const files = sceneFiles("transforms");
  const source = readFileSync(new URL("../fixtures/scenes/material-probes.js", import.meta.url));
  files.set("scene.js", source);
  files.delete("stage.js");
  files.set(
    "index.html",
    new TextEncoder().encode(
      '<!doctype html><meta charset="utf-8"><script type="module" src="scene.js"></script>',
    ),
  );
  const page = await lab.open({
    files,
    width: 32,
    height: 32,
    clock: "real",
    libraries: ["vendor/three.module.js", "vendor/three.core.js"],
    idFunctions: ["generateUUID"],
  });
  try {
    if (
      !(await page.page.evaluate<boolean>(
        'Boolean(document.createElement("canvas").getContext("webgl2"))',
      ))
    )
      return { status: "unsupported" as const, reason: "webgl2_unavailable" };
    const seen = await page.page.evaluate<{
      adapter: string | null;
      contextLost: boolean;
      stages: StageSamples;
      compressed:
        | { status: "unsupported"; reason: string }
        | { status: "observed"; format: "bc1-rgb565"; pixel: Pixel };
      extensions: string[];
      drawingBufferColorSpace: string | null;
    }>("window.materialProbes()");
    if (seen.contextLost || (await page.contextLost()))
      return { status: "blocked" as const, reason: "context_lost" };
    const checks = judgeMaterialStages(seen.stages);
    const compressed =
      seen.compressed.status === "observed"
        ? { ...seen.compressed, match: matches(seen.compressed.pixel, [255, 0, 0, 255]) }
        : seen.compressed;
    return {
      status:
        Object.values(checks).every(Boolean) &&
        page.errors.length === 0 &&
        (compressed.status === "unsupported" || compressed.match)
          ? ("matched" as const)
          : ("drift" as const),
      ...seen,
      checks,
      revision: THREE_VERSION,
      browser: lab.version,
      classification: adapterClass(seen.adapter),
      compressed,
      gamutEvidence: "linear-srgb-render-target" as const,
      source: structuredDigest("three/v1/material-probes", source.toString("utf8")),
      errors: page.errors,
      external: await page.externalInputs(),
      evidenceClass: "synthetic" as const,
    };
  } finally {
    await page.close();
  }
}
