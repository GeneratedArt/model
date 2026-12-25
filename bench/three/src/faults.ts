import type { SceneRequest } from "./run.ts";
import type { SceneName } from "./scenes.ts";

/** Deliberate mistakes, each of which one check must catch. */
export const FAULTS = {
  "wrong-transform-order": {
    scene: "transforms",
    request: {
      edits: [
        {
          file: "scene.js",
          find: 'arm.rotation.set(0.3, 0.5, -0.2, "XYZ")',
          replace: 'arm.rotation.set(0.3, 0.5, -0.2, "ZYX")',
        },
      ],
    },
  },
  // Treating encoded texels as linear means they are encoded a second time on output.
  "double-color-conversion": {
    scene: "swatches",
    request: {
      edits: [
        {
          file: "scene.js",
          find: '"./textures/painted.png", THREE.SRGBColorSpace',
          replace: '"./textures/painted.png", THREE.NoColorSpace',
        },
      ],
    },
  },
  "missing-texture": { scene: "swatches", request: { without: ["textures/painted.png"] } },
  "stale-resize": {
    scene: "transforms",
    request: {
      resizeTo: { width: 240, height: 120 },
      edits: [{ file: "stage.js", find: "camera.updateProjectionMatrix();", replace: "" }],
    },
  },
} as const satisfies Record<string, { scene: SceneName; request: SceneRequest }>;
export type FaultName = keyof typeof FAULTS;

/** Lines whose removal leaks, and the WebGL objects that then pile up. */
export const LEAKS = {
  "texture.dispose();": ["Texture"],
  "geometry.dispose();": ["Buffer"],
  "target.dispose();": ["Framebuffer", "Renderbuffer", "Texture"],
} as const;
