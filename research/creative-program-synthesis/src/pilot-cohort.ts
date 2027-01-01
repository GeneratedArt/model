import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { reviewProgram } from "./review.ts";
import { synthesize, templateCandidate, type ProgramIntent } from "./synthesis.ts";

const cases = [
  [
    "copper-current",
    "Integrate amber currents through a fixed mineral centre and bend the outer streamlines.",
    "canvas",
    "current",
    true,
  ],
  [
    "tidal-contours",
    "Cut hollow indigo distance bands into a warped field of tidal marks.",
    "svg",
    "contours",
    false,
  ],
  [
    "tessellated-stars",
    "Cluster pale star samples into repeated offset accents with a stable centre.",
    "three",
    "constellation",
    true,
  ],
  [
    "amber-branches",
    "Bend a branching brass ornament around a fixed dot without changing the branch density.",
    "p5",
    "folds",
    true,
  ],
  [
    "green-isobars",
    "Repeat thin green isobars over an independent seeded accent layer around clear negative space.",
    "canvas",
    "contours",
    true,
  ],
  [
    "blue-threshold",
    "Spread clusters across a static blue threshold and warp them toward its outer corners.",
    "svg",
    "constellation",
    false,
  ],
  [
    "stone-echo",
    "Layer the outline of a stone branching form with a slowly displaced echo.",
    "three",
    "folds",
    true,
  ],
  [
    "nocturnal-flows",
    "Carry sparse lilac marks along a deterministic field while the focal point stays fixed.",
    "p5",
    "current",
    true,
  ],
] as const;

export const PILOT_COHORT = cases.map(([id, brief, target, arrangement, motion], index) => {
  const intent: ProgramIntent = {
    version: 1,
    briefDigest: structuredDigest("creative-pilot-brief/v1", { id, brief }),
    target,
    arrangement,
    motion,
    frames: motion ? 25 : 1,
    seed: 853 + 41 * index,
    width: 80,
    height: 72,
    palette: index % 2 ? ["#246f9c", "#e7bb67"] : ["#85b59c", "#e1c4f1"],
    fixedFocus: true,
    density: 8 + index,
    lockedDensity: true,
  };
  return { id, brief, intent };
});

export function compareDevelopmentArms() {
  const rows = PILOT_COHORT.map(({ id, intent }) => {
    const search = synthesize(intent);
    const cases = (
      [
        ["template", templateCandidate(intent)],
        ["reviewed_retrieval", search.baseline],
        ["graph_search", search.candidates[0] ?? null],
      ] as const
    ).map(([arm, candidate]) => {
      if (!candidate) return { arm, status: "UNAVAILABLE" as const };
      const checked = reviewProgram(intent, candidate.program);
      if (checked.status !== "observed")
        return { arm, status: "REFUSED" as const, reason: checked.reason };
      if (checked.evidence.problems.length > 0)
        return { arm, status: "REFUSED" as const, reason: checked.evidence.problems.join(",") };
      const edit = candidate.program.controls.find(({ locked }) => !locked);
      let sensitivity = null;
      if (edit) {
        const updated = applyEdit(candidate.program, {
          base: candidate.digest,
          changes: [{ control: edit.name, from: edit.value, to: edit.maximum }],
        });
        const after = reviewProgram(intent, updated.program);
        sensitivity = {
          control: edit.name,
          frameChanged:
            after.status === "observed" &&
            checked.evidence.frames.some(
              (frame, i) => frame.rgbaDigest !== after.evidence.frames[i]?.rgbaDigest,
            ),
          rollbackExact: applyEdit(updated.program, updated.inverse).digest === candidate.digest,
        };
      }
      return {
        arm,
        status: "SYNTHETIC_VERIFIED" as const,
        artifact: checked.project.digest,
        graph: candidate.digest,
        problems: checked.evidence.problems,
        sensitivity,
        frames: checked.evidence.frames.map(({ rgbaDigest }) => rgbaDigest),
      };
    });
    return {
      id,
      intent: search.intentDigest,
      cases,
      model: { status: "BLOCKED" as const, reason: "authorized_model_required" },
    };
  });
  return {
    schema: "generatedart.creative-pilot-comparison/v1",
    cohortDigest: structuredDigest("creative-pilot-cohort/v1", PILOT_COHORT),
    rows,
    artworkSandbox: "BLOCKED",
  };
}
