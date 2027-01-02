import { decodePng } from "../../../bench/browser/src/png.ts";
import { decodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { frameGeometry } from "../../../packages/visual-program/src/reference.ts";
import { type Bundle, verify } from "./index.ts";
import { inspectLoop } from "./video.ts";

/** Observe the artifact types and declared presentation constraints independently of direction selection. */
export function diagnoseBundle(bundle: Bundle) {
  if (!verify(bundle)) return { status: "refused" as const, reason: "unverified_artifacts" };
  const still = decodePng(bundle.raster);
  const scene = decodeGlb(bundle.mesh);
  const clip = inspectLoop(bundle.video);
  if (!clip) return { status: "refused" as const, reason: "invalid_video_frames" };
  const centre = { x: Math.floor(still.width / 2), y: Math.floor(still.height / 2) };
  const background = Buffer.from(bundle.program.background.slice(1), "hex");
  let centreInk = 0;
  let coverage = 0;
  for (let y = 0; y < still.height; y++) {
    for (let x = 0; x < still.width; x++) {
      const offset = (y * still.width + x) * 4;
      if (background.every((value, i) => value === still.rgba[offset + i])) continue;
      coverage++;
      if (Math.abs(x - centre.x) <= 2 && Math.abs(y - centre.y) <= 2) centreInk++;
    }
  }
  const layers = [...bundle.still.matchAll(/<g id="(form-[0-9]+)">/gu)].map(([, id]) => id);
  const subjectIds = bundle.settings.workflow.subjectIds;
  if (
    coverage === 0 ||
    centreInk !== 0 ||
    layers.length !== subjectIds.length ||
    layers.some((id, i) => id !== subjectIds[i]) ||
    scene.instances.some(({ id }, i) => id !== subjectIds[i])
  )
    return { status: "refused" as const, reason: "artistic_constraint_mismatch" };
  return {
    status: "observed" as const,
    evidenceClass: "synthetic" as const,
    selection: bundle.settings.selection,
    code: {
      method: "bounded_graph_interpreter",
      controls: bundle.program.controls.map(({ name }) => name),
      marks: frameGeometry(bundle.program, 0).marks.length,
      browser: bundle.receipt.browser,
    },
    still: {
      method: "decoded_png_and_svg_layer_check",
      layers,
      coverage,
      centreInk,
      decoded: sha256(still.rgba),
    },
    scene: {
      method: "decoded_glb",
      objects: scene.instances.map(({ id }) => id),
      camera: bundle.settings.camera,
    },
    animation: {
      method: "decoded_yuv4mpeg2",
      frames: clip.frames,
      durationMs: clip.durationMs,
      distinctFrames: new Set(clip.digests).size,
    },
    data: bundle.settings.workflow.syntheticInput ?? null,
  };
}
