import { historicalEvidence, type HistoryQuery } from "./history.ts";
import {
  eligibleMethods,
  reviewInventory,
  type Library,
  type Query,
} from "../../../knowledge/creative/src/index.ts";
import {
  requireApproved,
  semanticControls,
  type ApprovedBrief,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { alternatives } from "../../../research/art-direction/src/direction.ts";
import {
  selectTarget,
  type HostSnapshot,
  type TargetRequest,
} from "../../../knowledge/creative-runtimes/src/profiles.ts";

export function planTechnique(
  brief: ApprovedBrief,
  target: TargetRequest,
  host: HostSnapshot,
  library: Library,
  query: Query = {},
  history?: HistoryQuery,
) {
  const checked = requireApproved(brief);
  const semantics = semanticControls(checked.brief);
  const direction = alternatives(checked);
  const choices = selectTarget(target, host);
  const locks = checked.brief.features
    .filter((feature) => feature.origin === "explicit" || feature.origin === "corrected")
    .map(({ field, value }) => ({ field, value }));
  const required = Array.isArray(semantics.deliverables) ? semantics.deliverables : [];
  const outputMatch = required.every((medium) =>
    medium === "svg"
      ? target.outputs.includes("svg")
      : medium === "raster"
        ? target.outputs.includes("png") || target.outputs.includes("canvas")
        : medium === "scene3d"
          ? target.outputs.includes("gltf")
          : medium === "code",
  );
  const runtime = choices.choice;
  const compatible =
    runtime !== null &&
    outputMatch &&
    (semantics.target === undefined ||
      (semantics.target === "svg" && target.outputs.includes("svg")) ||
      (semantics.target === "canvas" &&
        runtime.profile.device === "cpu" &&
        target.outputs.includes("canvas")) ||
      (semantics.target === "p5" && runtime.profile.id.includes("p5")) ||
      (semantics.target === "three" && runtime.profile.id.includes("three")));
  const methodTarget = target.outputs.includes("svg")
    ? "svg"
    : semantics.target === "p5"
      ? "p5"
      : semantics.target === "three"
        ? "three"
        : target.outputs.includes("canvas") && semantics.target === "canvas"
          ? "canvas"
          : undefined;
  const methods =
    compatible &&
    methodTarget !== undefined &&
    (query.target === undefined || query.target === methodTarget)
      ? eligibleMethods(library, { ...query, target: methodTarget }).slice(0, 3)
      : [];
  const observations = history === undefined ? [] : historicalEvidence(history);
  const historyReady = history === undefined || observations.length > 0;
  const sources = new Map(library.sources.map((source) => [source.id, source]));
  return {
    outcome: methods.length === 0 || !historyReady ? "abstain" : "candidates",
    observations,
    briefDigest: checked.semanticDigest,
    locks,
    direction: direction.directions.map((structure) => ({
      id: structure.structure.id,
      role: "contemporary-interpretation",
    })),
    runtime: compatible
      ? { id: runtime.profile.id, stage: runtime.stage, fingerprint: choices.fingerprint }
      : null,
    refusal: !compatible
      ? "runtime_or_medium_unavailable"
      : !historyReady
        ? "historical_evidence_unavailable"
        : methods.length === 0
          ? "reviewed_method_unavailable"
          : null,
    methods: (historyReady ? methods : []).map(({ card, digest, evidence }) => ({
      id: card.id,
      digest,
      evidence,
      role: "technical-method",
      controls: card.parameters,
      citations: card.sources
        .filter((source) => source.role !== "history")
        .flatMap(({ id, role }) => {
          const source = sources.get(id);
          return source
            ? [
                {
                  id,
                  role,
                  locator: source.locator,
                  version: source.version,
                  checked: source.checked.how,
                },
              ]
            : [];
        }),
    })),
    reviewInventory: reviewInventory(library),
  };
}
