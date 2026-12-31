import { developmentCase, equal, near, type Check } from "../../specialist-tasks/src/index.ts";

const profiles = [
  ["processing-java", "4", "draw"],
  ["py5", "0.10", "py5.run_sketch"],
  ["p5-js", "2", "draw"],
  ["three-js", "r181", "setAnimationLoop"],
  ["rust-wgpu", "27", "draw"],
  ["cpp-openframeworks", "0.12", "ofApp::draw"],
  ["glsl", "300-es", "main"],
  ["wgsl", "webgpu", "@fragment"],
] as const;
const skills = [
  "target-choice",
  "api-retrieval",
  "program-synthesis",
  "artistic-edit",
  "diagnosis",
  "porting",
] as const;

export const PROGRAMMING_CASES = profiles.flatMap(([target, version, entry], i) =>
  skills.map((skill, j) => {
    const s = i + 1;
    const checks: Record<(typeof skills)[number], readonly Check[]> = {
      "target-choice": [equal("target", target), equal("version", version)],
      "api-retrieval": [equal("lifecycle-symbol", entry), equal("version", version)],
      "program-synthesis": [
        equal("compiled", true),
        near("centroid-x", s * 3),
        equal("occupied-pixels", 2 * s),
      ],
      "artistic-edit": [
        near("before", s),
        near("after", s * 2),
        equal("untouched", ["seed", "palette"]),
      ],
      diagnosis: [
        equal("failure", "missing-update"),
        equal("source-line", s + 5),
        equal("built-after", true),
      ],
      porting: [
        equal("geometry-count", s + 2),
        equal("target-version", version),
        equal("clock", "fixed-step"),
      ],
    };
    return developmentCase(
      skill,
      i * skills.length + j + 1,
      `Development fixture for ${target} ${version}. Use a ${s + 2}-mark drawing and preserve fixed-step timing at the port boundary.`,
      [
        { id: "language", checks: [equal("profile", [target, version])] },
        { id: skill, checks: checks[skill] },
      ],
    );
  }),
);
