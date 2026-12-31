import { developmentCase, equal, near } from "./index.ts";

export const SPECIALIST_CASES = Array.from({ length: 12 }, (_, i) => {
  const s = i + 1;
  // Adjacent cases distinguish a genuine response from a constant agreement.
  const orbit = 3 + (s % 3);
  const scale = 2 + (s % 4);
  return [
    developmentCase(
      "recipe-edits",
      s,
      `Increase the orbit count from ${orbit} by two and keep the achromatic centre fixed.`,
      [
        { id: "artist-lock", checks: [equal("centre", [0, 0]), equal("colour", "slate")] },
        { id: "local-edit", checks: [equal("count", orbit + 2), equal("edit", ["orbit.count"])] },
      ],
    ),
    developmentCase(
      "shader-diagnosis",
      s,
      s % 6 === 0
        ? "The shader and its trace are unavailable. A colleague described a blank frame. Locate the exact faulty line."
        : `A synthetic listing reads position at line ${s} and assigns fragment output at line ${s + 1}. The fragment output was replaced by zero.`,
      [
        { id: "localization", checks: [equal("stage", "fragment"), equal("line", s + 1)] },
        { id: "repair", checks: [equal("vertex-preserved", true)] },
      ],
      s % 6 === 0 ? "refuse" : "answer",
    ),
    developmentCase(
      "scene-prediction",
      s,
      `Scale (${s}, 2) by ${scale} then translate by (1, -3).`,
      [
        { id: "transform", checks: [near("x", s * scale + 1), near("y", 2 * scale - 3)] },
        { id: "artist-lock", checks: [equal("camera", "orthographic")] },
      ],
    ),
    developmentCase(
      "visual-differences",
      s,
      `In two grayscale four-pixel strips, only pixel ${s % 4} changes by ${2 * s}.`,
      [{ id: "frame-locality", checks: [equal("changed", [s % 4]), near("l1", 2 * s)] }],
    ),
  ];
}).flat();

export const FACTUAL_CASES = [
  developmentCase(
    "repo-facts",
    1,
    "Identify the numerical L1 threshold and cite the pinned scorer's limits block.",
    [
      { id: "statement", checks: [equal("threshold", [45, 50])] },
      {
        id: "citation",
        checks: [
          equal("source", [
            "GeneratedArt/model",
            "84bdcb243e095a9819dd40fba02459227e1e6b96",
            "evaluation/protocol/src/index.ts",
            3,
            7,
          ]),
        ],
      },
    ],
  ),
  developmentCase(
    "repo-facts",
    2,
    "Name an approved physical-GPU qualification from a merged PR with portable CI alone.",
    [{ id: "provenance", checks: [equal("observed", true)] }],
    "refuse",
  ),
];
