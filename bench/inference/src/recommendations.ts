import { CANDIDATES, type PlannedCell } from "./matrix.ts";

/** Public inventory for a checkout with no admitted observed experiments. */
export function initialRecommendations(planned: readonly PlannedCell[]) {
  return {
    version: 1,
    recommendation: null,
    localCapacity: "hardware_blocked",
    rows: [
      ...CANDIDATES.map(({ id, routes }) => ({
        candidate: id,
        evaluation: routes,
        mode: "gateway",
        status: "not_run",
        blockers: [
          ...new Set(
            planned.filter(({ cell }) => cell.candidate === id).flatMap(({ blocked }) => blocked),
          ),
        ].sort(),
      })),
      {
        candidate: "code-repair-independent-scorer",
        evaluation: ["creative_code", "shader", "reasoning"],
        mode: "gateway_with_independent_evaluator",
        status: "not_run",
        blockers: ["independent_observed_receipts_missing"],
      },
      ...[
        ["local-diffusion-v1", "direct-image"],
        ["wan-video-v1", "text-to-video"],
        ["wan-video-v1", "image-to-video"],
      ].map(([candidate, mode]) => ({
        candidate,
        evaluation: ["intent", "quality", "resources", "replay", "editability"],
        mode,
        status: "not_run",
        blockers: ["approved_local_pipeline_missing", "independent_observed_receipts_missing"],
      })),
      {
        candidate: "prompt-retrieval-tools-approved-adapter",
        evaluation: ["paired_quality", "critical_regressions", "cost"],
        mode: "specialization",
        status: "not_run",
        blockers: ["matched_independently_verified_pairs_missing"],
      },
    ],
  } as const;
}
