import { developmentCase, equal, near, type Case } from "../../specialist-tasks/src/index.ts";

const targetFamilies = ["canvas", "glsl", "scene3d", "audio-visual"] as const;
const defects = [
  "blank-output",
  "offscreen-camera",
  "incorrect-depth",
  "frozen-motion",
  "aliasing",
  "memory-growth",
] as const;

export const REPAIR_CASES = targetFamilies.flatMap((target, i) =>
  defects.map((defect, j) => {
    const line = 8 + j * 2 + i;
    const fixture = developmentCase(
      "repair-" + target,
      j + 1,
      `Localize ${defect} on the synthetic ${target} trace. Preserve artist controls and change one operation near the first failed measurement.`,
      [
        { id: "diagnosis", checks: [equal("failure", defect), equal("first-line", line)] },
        {
          id: "scope",
          checks: [
            equal("changed-files", [`src/${target}.fixture`]),
            equal("changed-lines", 1),
            equal("artist-locks", ["camera", "palette", "seed"]),
            equal("tests-changed", false),
          ],
        },
        {
          id: "replay",
          checks: [
            equal("control-unchanged", true),
            equal("rendered", true),
            near("defect-residue", 0),
          ],
        },
      ],
    );
    return { fixture, target, defect, line };
  }),
);

export function formatDiagnostic(fixture: Case, target: string, defect: string, firstLine: number) {
  if (
    !REPAIR_CASES.some(
      (row) =>
        row.fixture.id === fixture.id &&
        row.target === target &&
        row.defect === defect &&
        row.line === firstLine,
    )
  )
    return null;
  return {
    schema: "generatedart.visual-diagnostic/v1",
    evidenceClass: "synthetic",
    fixture: fixture.id,
    target,
    version: fixture.version,
    fault: defect,
    firstLine,
    locked: ["camera", "palette", "seed"],
    maxRepairs: 2,
    rollback: "restore-original-source-and-seed",
  } as const;
}
