import type {
  ArtworkManifest,
  Environment,
  ReplayObservation,
} from "@generatedart/artwork-manifest";
import { compareRasters } from "@generatedart/artwork-manifest";
import type { BrowserLab, LabPage, Raster } from "@generatedart/bench-browser";
import { GL_CENSUS_SCRIPT, recipeAsRun } from "@generatedart/bench-browser";
import { SCENES, sceneFiles, sceneManifest } from "./scenes.ts";
import type { Edit, SceneName } from "./scenes.ts";

/** A value the platform did not give us. It is never replaced by zero. */
export interface Unavailable {
  status: "unavailable";
  reason: string;
}

export interface SceneSnapshot {
  revision: string;
  camera: { type: string; projection: number[]; worldToCamera: number[] };
  world: Record<string, number[]>;
  objects: { name: string; vertices: number; indices: number | null; material: string }[];
  textures: { name: string; colorSpace: string; width: number; height: number }[];
  outputColorSpace: string;
  toneMapping: number;
  toneMappingExposure: number;
  drawingBuffer: [number, number];
  cssSize: [number, number];
  pixelRatio: number;
  contextAttributes: Record<string, unknown>;
  adapter: string | null;
  drawCalls: number;
  gpuTimeMs: Unavailable;
  gpuMemoryBytes: Unavailable;
}

const SNAPSHOT = `(() => {
  const { THREE, renderer, scene, camera } = window.__three;
  const gl = renderer.getContext();
  const debug = gl.getExtension("WEBGL_debug_renderer_info");
  const world = {}, objects = [], textures = new Map();
  scene.updateMatrixWorld(true);
  scene.traverse((o) => {
    if (o.name) world[o.name] = o.matrixWorld.toArray();
    if (!o.geometry) return;
    objects.push({ name: o.name, vertices: o.geometry.attributes.position.count,
      indices: o.geometry.index ? o.geometry.index.count : null, material: o.material.type });
    const map = o.material.map;
    if (map) textures.set(map.uuid, { name: map.name, colorSpace: map.colorSpace,
      width: map.image ? map.image.width : 0, height: map.image ? map.image.height : 0 });
  });
  const canvas = renderer.domElement;
  return {
    revision: THREE.REVISION,
    camera: { type: camera.type, projection: camera.projectionMatrix.toArray(),
      worldToCamera: camera.matrixWorldInverse.toArray() },
    world, objects, textures: [...textures.values()],
    outputColorSpace: renderer.outputColorSpace,
    toneMapping: renderer.toneMapping,
    toneMappingExposure: renderer.toneMappingExposure,
    drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
    cssSize: [canvas.clientWidth, canvas.clientHeight],
    pixelRatio: renderer.getPixelRatio(),
    contextAttributes: gl.getContextAttributes(),
    adapter: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
    drawCalls: renderer.info.render.calls,
    gpuTimeMs: { status: "unavailable", reason: gl.getExtension("EXT_disjoint_timer_query_webgl2")
      ? "not_measured_here" : "timer_extension_missing" },
    gpuMemoryBytes: { status: "unavailable", reason: "webgl_does_not_report_memory" },
  };
})()`;

export interface SceneRequest {
  edits?: Edit[];
  /** Files left out of the bundle, to see what a missing one does. */
  without?: string[];
  width?: number;
  height?: number;
  devicePixelRatio?: number;
  /** Change the page size after the first frame, as a viewer would. */
  resizeTo?: { width: number; height: number };
  references?: ReadonlyMap<number, Raster>;
  /** The recorded manifest to replay. Without one, the scene's draft is used. */
  manifest?: ArtworkManifest;
}

export type SceneRun =
  | { outcome: "unsupported"; reason: string }
  | {
      outcome: "completed" | "failed";
      reasons: string[];
      snapshot: SceneSnapshot;
      rasters: Map<number, Raster>;
      environment: Environment;
      observation: ReplayObservation;
      logs: { errors: string[]; missing: string[]; console: string[] };
    };

/** Open a scene and wait until it says it is ready, or say why it will not be. */
export async function openScene(
  lab: BrowserLab,
  name: SceneName,
  request: SceneRequest = {},
): Promise<{ page: LabPage; ready: boolean; files: Map<string, Uint8Array> }> {
  const base = SCENES[name];
  const files = sceneFiles(name, request.edits);
  for (const path of request.without ?? []) {
    if (!files.delete(path)) throw new RangeError("no such file to leave out");
  }
  const page = await lab.open({
    files,
    width: request.width ?? base.width,
    height: request.height ?? base.height,
    devicePixelRatio: request.devicePixelRatio ?? 1,
    libraries: ["vendor/three.core.js", "vendor/three.module.js"],
    idFunctions: ["generateUUID"],
    headScript: GL_CENSUS_SCRIPT,
  });
  // Module scripts that await textures can finish after the load event.
  for (let i = 0; i < 200; i++) {
    if (await page.page.evaluate<boolean>("Boolean(window.__three)")) {
      return { page, ready: true, files };
    }
    if (page.errors.length > 0) break;
    await new Promise((done) => setTimeout(done, 10));
  }
  return { page, ready: false, files };
}

export async function runScene(
  lab: BrowserLab,
  name: SceneName,
  request: SceneRequest = {},
): Promise<SceneRun> {
  const { page, ready, files } = await openScene(lab, name, request);
  try {
    if (!ready) {
      const gl = await page.page.evaluate<boolean>(
        "Boolean(document.createElement('canvas').getContext('webgl2'))",
      );
      if (!gl) return { outcome: "unsupported", reason: "webgl2_unavailable" };
      throw new Error(`the scene did not start: ${page.errors[0] ?? "no error was reported"}`);
    }
    const manifest = structuredClone(request.manifest ?? sceneManifest(name));
    Object.assign(manifest.frame, {
      width: request.width ?? manifest.frame.width,
      height: request.height ?? manifest.frame.height,
      devicePixelRatio: request.devicePixelRatio ?? 1,
    });
    if (request.resizeTo) {
      await page.page.setViewportSize(request.resizeTo);
      await page.page.evaluate("__lab.settle()");
    }
    const rasters = new Map<number, Raster>();
    const frames: ReplayObservation["frames"] = [];
    const promise = manifest.reproducibility;
    for (const frame of manifest.frame.clock.captureFrames) {
      await page.toFrame(frame);
      const shot = await page.capture();
      rasters.set(frame, shot);
      const reference = request.references?.get(frame);
      const comparable = reference?.rgba.length === shot.rgba.length;
      frames.push({
        frame,
        rgbaDigest: shot.digest,
        changedPixelRatio:
          reference && comparable && promise.class === "bounded-visual"
            ? compareRasters(reference.rgba, shot.rgba, promise.maxChannelDelta).changedPixelRatio
            : null,
      });
    }
    const snapshot = await page.page.evaluate<SceneSnapshot>(SNAPSHOT);
    const environment = lab.environment("webgl2", snapshot.adapter);
    const reasons = [
      ...(page.missing.length > 0 ? ["file_missing"] : []),
      ...(page.errors.length > 0 ? ["page_error"] : []),
      ...((await page.page.evaluate<boolean>("__gl.lost()")) ? ["context_lost"] : []),
      ...(page.console.some((line) => line.startsWith("error: THREE")) ? ["renderer_error"] : []),
    ];
    return {
      outcome: reasons.length > 0 ? "failed" : "completed",
      reasons,
      snapshot,
      rasters,
      environment,
      observation: {
        recipeDigest: recipeAsRun(manifest, files),
        environment,
        externalInputs: await page.externalInputs(),
        frames,
        traceDigest: null,
        states: [],
        invariants: [],
        variation: null,
      },
      logs: {
        errors: [...page.errors],
        missing: [...page.missing],
        console: [...page.console],
      },
    };
  } finally {
    await page.close();
  }
}

export interface CycleReading {
  gl: Record<string, number>;
  three: Record<string, number>;
}

/** Live object counts after each load, resize, render and dispose cycle. */
export async function runCycles(
  lab: BrowserLab,
  cycles: number,
  edits: Edit[] = [],
): Promise<CycleReading[]> {
  const { page, ready } = await openScene(lab, "lifecycle", { edits });
  try {
    if (!ready) throw new Error(`the scene did not start: ${page.errors[0] ?? "unknown"}`);
    const readings: CycleReading[] = [];
    for (let i = 0; i < cycles; i++) {
      const { lost, ...reading } = await page.page.evaluate<CycleReading & { lost: boolean }>(
        `__cycle(${i}).then((three) => ({ three, gl: __gl(), lost: __gl.lost() }))`,
      );
      // A lost context creates nothing, which would look like a scene without leaks.
      if (lost) throw new Error("the graphics context was lost, so nothing was counted");
      readings.push(reading);
    }
    if (page.errors.length > 0) throw new Error(`a cycle failed: ${page.errors[0] ?? ""}`);
    return readings;
  } finally {
    await page.close();
  }
}
