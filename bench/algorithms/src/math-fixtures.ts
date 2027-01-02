import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { approveBrief } from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { selectDirection } from "../../../research/art-direction/src/direction.ts";
import { MATH_METHODS, type MathMethod, type MathRequest } from "./math-plan.ts";

export function fixtureSelection(method: MathMethod) {
  const text =
    method === "semantic-scene" ? "three blue forms; 3D scene; use no red" : "quiet storm";
  const brief = parseBrief(text, "en");
  return selectDirection(approveBrief(brief, brief.revision), "flow-lines");
}

export function fixtureRequest(method: MathMethod): MathRequest {
  const profile = MATH_METHODS[method];
  const [width, height] = profile.size;
  const acceptedLosses = [
    ...(profile.medium === "scene3d"
      ? ["procedural_history_baked", "camera_and_lighting_kept_in_source"]
      : []),
    ...(method === "four-space-section"
      ? ["single_section_glb_omits_fourth_axis_and_rotation_tracks"]
      : []),
  ];
  return {
    version: 1,
    method,
    goals: [...profile.goals],
    output: {
      medium: profile.medium,
      method:
        profile.medium === "scene3d"
          ? "editable_scene"
          : profile.medium === "raster"
            ? "procedural_still"
            : "editable_vector",
      targetVersion: 1,
      width,
      height,
      seed: 416,
      frameAtMs: null,
      camera: profile.medium === "scene3d" ? "orbit" : "front",
      requestedBudgetMs: 30_000,
      rightsDigest: structuredDigest("math-art/v1/fixture-rights", {
        use: "original-synthetic-offline-study",
      }),
    },
    acceptedLosses,
    ...(method === "semantic-scene"
      ? {
          scene: {
            words: "three translucent fins around an empty chamber",
            scale: { size: [0.42, 1.6, 0.26], spacing: 1.1, clearance: 1.4 },
          },
        }
      : {}),
  };
}
