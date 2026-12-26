import { readFileSync } from "node:fs";
import type { ArtworkManifest } from "@generatedart/artwork-manifest";
import { parseManifest } from "@generatedart/artwork-manifest";
import { decodePng, encodePng } from "@generatedart/bench-browser";
import type { BrowserLab, Raster } from "@generatedart/bench-browser";
import { sha256 } from "@generatedart/contracts";
import { replay } from "./replay.ts";
import type { Replay, ReplayRequest } from "./replay.ts";
import { draftManifest, workFiles } from "./works.ts";
import type { Work } from "./works.ts";

export const requestFor = (
  work: Work,
  manifest: ArtworkManifest,
  references = referencesFor(work),
): ReplayRequest => ({
  manifest,
  files: workFiles(work),
  fonts: work.fonts,
  trace: work.trace,
  invariants: work.invariants,
  references,
  variationSamples:
    work.promise.class === "variable" ? (work.promise.expectedVariation?.samples ?? 0) : 0,
});

const referenceUrl = (work: Work, frame: number) =>
  new URL(`../fixtures/references/${work.name}-${frame}.png`, import.meta.url);

/** Only the bounded-visual work ships reference pixels. The others are judged by digest. */
function referencesFor(work: Work): Map<number, Raster> {
  if (work.promise.class !== "bounded-visual") return new Map();
  return new Map(
    work.frames.map((frame) => [frame, decodePng(readFileSync(referenceUrl(work, frame)))]),
  );
}

export function recordedManifest(work: Work): ArtworkManifest {
  return parseManifest(
    readFileSync(new URL(`../fixtures/manifests/${work.name}.json`, import.meta.url), "utf8"),
  );
}

/** Replay a work and write what it did into a manifest as the new promise. */
export async function recordWork(
  lab: BrowserLab,
  work: Work,
): Promise<{ manifest: ArtworkManifest; replay: Replay; references: Map<URL, Uint8Array> }> {
  const manifest = draftManifest(work);
  const pinned = work.promise.class === "variable" ? null : lab.environment(work.api);
  manifest.runtime.pinnedEnvironment = pinned;
  const run = await replay(lab, {
    ...requestFor(work, manifest, new Map()),
    variationSamples: 0,
  });
  if (run.outcome !== "completed") throw new Error(`${work.name}: ${run.reasons.join(", ")}`);
  const promise = manifest.reproducibility;
  if (promise.class === "frozen" || promise.class === "bounded-visual") {
    promise.checkpoints = run.observation.frames.map(({ frame, rgbaDigest }) => ({
      frame,
      rgbaDigest,
    }));
  } else if (promise.class === "interactive") {
    promise.checkpoints = run.observation.states;
  }
  const references = new Map<URL, Uint8Array>();
  if (promise.class !== "variable") {
    for (const [frame, raster] of run.rasters) {
      const encoded = encodePng(raster);
      if (promise.class === "bounded-visual") references.set(referenceUrl(work, frame), encoded);
      const seen = run.observation.frames.find((f) => f.frame === frame);
      manifest.outputs.push({
        name: `frame-${frame}`,
        mediaType: "image/png",
        encodedDigest: sha256(encoded),
        rgbaDigest: seen?.rgbaDigest ?? null,
        width: raster.width,
        height: raster.height,
        frame,
        environment: lab.environment(work.api),
      });
    }
  }
  return { manifest, replay: run, references };
}
