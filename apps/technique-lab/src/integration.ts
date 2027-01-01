import type { RasterEvidence } from "./raster.ts";
import { historicalEvidence, type HistoryQuery } from "./history.ts";
import {
  retrieveTechniques,
  type Diagram,
  type TechniqueAccess,
  type TechniqueRequest,
} from "./retrieval.ts";

export interface TechniqueOptions {
  readonly request: TechniqueRequest;
  readonly access: TechniqueAccess;
  readonly diagram?: Diagram;
  readonly raster?: RasterEvidence;
}
import {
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
  technique?: TechniqueOptions,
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
  const observations = history === undefined ? [] : historicalEvidence(history);
  const historyReady = history === undefined || observations.length > 0;
  const result =
    compatible &&
    historyReady &&
    technique !== undefined &&
    methodTarget === technique.request.target
      ? retrieveTechniques(
          library,
          technique.request,
          technique.access,
          query,
          technique.diagram,
          technique.raster,
        )
      : null;
  const methods = result?.candidates ?? [];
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
          ? (result?.reason ?? "reviewed_method_unavailable")
          : null,
    visualEvidence: result && "visualEvidence" in result ? result.visualEvidence : null,
    methods: methods.map((method) => ({
      ...method,
      id: method.card,
      evidence: "tested",
      role: "technical-method",
    })),
    reviewInventory: reviewInventory(library),
  };
}
