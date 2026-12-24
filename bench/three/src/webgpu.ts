import type { BrowserLab, Raster } from "@generatedart/bench-browser";
import { GL_CENSUS_SCRIPT, probeWebGpu } from "@generatedart/bench-browser";
import type { Edit } from "./scenes.ts";
import { SCENES, sceneFiles, webgpuLibrary } from "./scenes.ts";

export type NodeRun =
  | { outcome: "unsupported" | "blocked"; reason: string }
  | { outcome: "failed"; reasons: string[] }
  | { outcome: "completed"; backend: string; raster: Raster };

/**
 * The swatch scene through Three.js's newer renderer, which has its own shader compiler.
 * It can draw with WebGPU or fall back to WebGL2, and falls back without being asked, so
 * the backend that really ran is part of the result.
 */
export async function runNodeRenderer(
  lab: BrowserLab,
  want: "webgpu" | "webgl2",
): Promise<NodeRun> {
  if (want === "webgpu") {
    const { outcome, reason } = await probeWebGpu(lab);
    if (outcome !== "available") return { outcome, reason: reason ?? "unknown" };
  }
  const swap = (file: string): Edit => ({
    file,
    find: "./vendor/three.module.js",
    replace: "./vendor/three.webgpu.js",
  });
  const files = sceneFiles("swatches", [
    swap("scene.js"),
    swap("stage.js"),
    {
      file: "stage.js",
      find: "new THREE.WebGLRenderer({ antialias: false, alpha: false })",
      replace: `new THREE.WebGPURenderer({ antialias: false, alpha: false, forceWebGL: ${want === "webgl2"} })`,
    },
    {
      file: "scene.js",
      find: "const renderer = stage({ camera, draw });",
      replace: "const renderer = stage({ camera, draw });\nawait renderer.init();",
    },
  ]);
  files.delete("vendor/three.module.js");
  for (const [path, bytes] of webgpuLibrary()) files.set(path, bytes);
  const { width, height } = SCENES.swatches;
  const page = await lab.open({ files, width, height, headScript: GL_CENSUS_SCRIPT });
  try {
    for (let i = 0; i < 500 && page.errors.length + page.missing.length === 0; i++) {
      if (await page.page.evaluate<boolean>("Boolean(window.__three)")) break;
      await new Promise((done) => setTimeout(done, 10));
    }
    const backend = await page.page.evaluate<string | null>(
      "window.__three ? (__three.renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2') : null",
    );
    const raster = await page.capture();
    const reasons = [
      ...(backend === null ? ["scene_did_not_start"] : []),
      ...(backend !== null && backend !== want ? ["another_backend_ran"] : []),
      ...((await page.page.evaluate<boolean>("__gl.lost()")) ? ["context_lost"] : []),
      // Three.js reports a lost WebGPU device on the console and draws on.
      ...(page.console.some((line) => line.startsWith("error: THREE")) ? ["renderer_error"] : []),
      ...(page.errors.length > 0 ? ["page_error"] : []),
      ...(page.missing.length > 0 ? ["file_missing"] : []),
    ];
    if (backend === null || reasons.length > 0) return { outcome: "failed", reasons };
    return { outcome: "completed", backend, raster };
  } finally {
    await page.close();
  }
}
