import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { ArtworkManifest } from "@generatedart/artwork-manifest";
import { encodePng, syntheticManifest } from "@generatedart/bench-browser";
import { MEASURED, PAINTED } from "./expected.ts";

export type SceneName = "transforms" | "swatches" | "motion" | "lifecycle";
export const THREE_VERSION = "0.188.0";

export const SCENES: Record<SceneName, { width: number; height: number; frames: number[] }> = {
  transforms: { width: 160, height: 120, frames: [0] },
  swatches: { width: 180, height: 20, frames: [0] },
  motion: { width: 160, height: 120, frames: [0, 15, 45] },
  lifecycle: { width: 96, height: 96, frames: [0] },
};

/** Library bytes come from the installed package and are never copied into this repository. */
function libraryFile(name: string): Uint8Array {
  const entry = createRequire(import.meta.url).resolve("three");
  return readFileSync(join(dirname(entry), name));
}

export const webgpuLibrary = (): [string, Uint8Array][] =>
  ["three.webgpu.js", "three.nodes.js", "three.core.js"].map((name) => [
    `vendor/${name}`,
    libraryFile(name),
  ]);

const solid = (color: readonly number[]) =>
  encodePng({
    width: 4,
    height: 4,
    rgba: Uint8Array.from({ length: 64 }, (_, i) => (i % 4 === 3 ? 255 : (color[i % 4] ?? 0))),
  });

/** A deliberate fault, made by changing one piece of a scene's source. */
export interface Edit {
  file: string;
  find: string;
  replace: string;
}

export function sceneFiles(name: SceneName, edits: Edit[] = []): Map<string, Uint8Array> {
  const at = (file: string) => readFileSync(new URL(`../fixtures/scenes/${file}`, import.meta.url));
  const files = new Map<string, Uint8Array>([
    ["index.html", at("index.html")],
    ["scene.js", at(`${name}.js`)],
    ["stage.js", at("stage.js")],
    ["vendor/three.module.js", libraryFile("three.module.js")],
    ["vendor/three.core.js", libraryFile("three.core.js")],
  ]);
  if (name === "swatches") files.set("textures/measured.png", solid(MEASURED));
  if (name === "swatches" || name === "lifecycle") {
    files.set("textures/painted.png", solid(PAINTED));
  }
  for (const { file, find, replace } of edits) {
    const text = Buffer.from(files.get(file) ?? []).toString("utf8");
    // An edit that matches nothing would make a fault test pass for no reason.
    if (text.split(find).length !== 2) throw new Error("an edit must match exactly once");
    files.set(file, Buffer.from(text.replace(find, () => replace)));
  }
  return files;
}

export function sceneManifest(name: SceneName): ArtworkManifest {
  const { width, height, frames } = SCENES[name];
  return syntheticManifest({
    name: `bench-three-${name}`,
    title: `Synthetic Three.js scene: ${name}`,
    createdBy: "bench-three",
    files: sceneFiles(name),
    dependencies: [
      {
        name: "three",
        version: THREE_VERSION,
        files: ["vendor/three.core.js", "vendor/three.module.js"],
        license: "MIT",
      },
    ],
    renderer: { name: "bench-three-page", revision: "1", digest: null },
    graphicsApi: "webgl2",
    width,
    height,
    devicePixelRatio: 1,
    clock: name === "motion" ? "fixed-step" : "static",
    captureFrames: frames,
    promise: {
      class: "bounded-visual",
      guarantee: "Marks and colors stay put. Edges may differ between graphics adapters.",
      checkpoints: [],
      maxChannelDelta: 2,
      maxChangedPixelRatio: 0.01,
    },
  });
}
