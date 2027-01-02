import { pathToFileURL } from "node:url";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { prepareArtwork, prepareFromLocalGateway, preparedReceipt } from "./execution.ts";
import { PILOT_COHORT } from "./pilot-cohort.ts";
import { synthesize, templateCandidate, type Candidate } from "./synthesis.ts";

// Development combinations were written separately from the family templates.
const briefs = [
  "Bend jade streamlines before drawing fading sand-coloured echoes. Keep the centre anchored.",
  "Warp a static contour into two indigo pockets with a small centre left visible.",
  "Warp the spokes of a pale constellation, then echo them around a fixed point.",
  "Spread a finite branching geometry and repeat its outer silhouette in offset stages.",
  "Curve a hollow perimeter before a slower echo. Keep the centre stable.",
  "Displace static blue constellations so the negative space gathers on one side.",
  "Turn folded marks into a warped outline and repeat its fading profile.",
  "Bend fine flow marks first, then layer fading offsets around the stationary centre.",
] as const;

export const EXECUTION_COHORT = PILOT_COHORT.map(({ id, intent }, index) => {
  const brief = briefs[index] ?? "";
  return {
    id: `${id}-composition`,
    brief,
    intent: {
      ...intent,
      seed: intent.seed + 601,
      width: 84,
      height: 76,
      briefDigest: structuredDigest("creative-execution-brief/v1", { id, brief }),
    },
  };
});

export async function executeMatchedCohort(
  approved?: (
    row: (typeof EXECUTION_COHORT)[number],
  ) => Parameters<typeof prepareFromLocalGateway>[2] | null,
) {
  const rows = [];
  for (const row of EXECUTION_COHORT) {
    const { id, brief, intent } = row;
    const search = synthesize(intent);
    const arms: [string, Candidate | null][] = [
      ["template", templateCandidate(intent)],
      ["reviewed_retrieval", search.baseline],
      [
        "graph_search",
        search.candidates.find((c) => c.structure.composition?.length === 2) ??
          search.candidates[0] ??
          null,
      ],
    ];
    const options = approved?.(row);
    const local = options ? await prepareFromLocalGateway(intent, brief, options) : null;
    const cases = arms.map(([arm, candidate]) => {
      if (!candidate) return { arm, status: "unavailable" as const };
      const built = prepareArtwork(intent, candidate);
      if (built.status !== "prepared") return { arm, ...built };
      const adjustable = candidate.program.controls.find(({ locked }) => !locked);
      let edit = null;
      if (adjustable) {
        const updated = applyEdit(candidate.program, {
          base: candidate.digest,
          changes: [{ control: adjustable.name, from: adjustable.value, to: adjustable.maximum }],
        });
        const edited = prepareArtwork(intent, {
          ...candidate,
          digest: updated.digest,
          program: updated.program,
        });
        edit = {
          control: adjustable.name,
          frameChanged:
            edited.status === "prepared" &&
            built.reference.frames.some(
              ({ rgbaDigest }, index) => rgbaDigest !== edited.reference.frames[index]?.rgbaDigest,
            ),
          rollbackExact: applyEdit(updated.program, updated.inverse).digest === candidate.digest,
        };
      }
      return {
        arm,
        status: "prepared" as const,
        graph: built.graphDigest,
        receipt: preparedReceipt(built),
        render: built.render,
        estimate: built.project.estimate,
        edit,
        frames: built.reference.frames.map(({ rgbaDigest }) => rgbaDigest),
      };
    });
    rows.push({
      id,
      cases,
      distinctGraphs: new Set(cases.flatMap((item) => ("graph" in item ? [item.graph] : []))).size,
      distinctSequences: new Set(
        cases.flatMap((item) => ("frames" in item ? [item.frames.join("/")] : [])),
      ).size,
      model: local
        ? {
            inference: local.inference,
            status: local.artwork?.status ?? "blocked",
            graph: local.artwork?.status === "prepared" ? local.artwork.graphDigest : null,
          }
        : { status: "blocked", reason: "authorized_model_required" },
    });
  }
  return {
    schema: "generatedart.creative-execution-comparison/v1",
    evidenceClass: "synthetic" as const,
    cohort: structuredDigest("creative-execution-cohort/v1", EXECUTION_COHORT),
    rows,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await executeMatchedCohort(), null, 2));
}
