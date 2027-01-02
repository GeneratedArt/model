import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { prepareRights, type RightsGraph } from "../../../governance/rights/src/index.ts";
import {
  eligibleMethods,
  TARGETS,
  type Card,
  type Library,
  type Query,
  type Target,
} from "../../../knowledge/creative/src/index.ts";
import { inspectRaster, type RasterEvidence } from "./raster.ts";
import { ALIASES, FEATURES, INPUTS, PROFILES, type Feature, type Input } from "./profiles.ts";

export interface TechniqueRequest {
  readonly text: string;
  readonly target: Target;
  readonly inputs: readonly Input[];
  readonly maxWork: number;
  readonly precision: "f32" | "f64";
  readonly features?: readonly Feature[];
  readonly ranker?: "lexical" | "facets" | "hybrid";
}

export interface Diagram {
  readonly id: string;
  readonly marks: readonly {
    readonly kind: "line" | "point" | "triangle" | "closed";
    readonly x: number;
    readonly y: number;
  }[];
}

/** Context is supplied by the owning local policy service, not by a search prompt. */
export interface TechniqueAccess {
  readonly graph: RightsGraph;
  readonly at: string;
}

const normalized = (text: string) => text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "");
const words = (value: string) => new Set(normalized(value).match(/[\p{L}\p{N}]+/gu) ?? []);
const phraseText = (value: string) =>
  normalized(value)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const cueMatch = (text: string, cue: string) => {
  const pattern = phraseText(cue);
  return /[\u3400-\u9fff]/u.test(pattern)
    ? text.includes(pattern)
    : ` ${text} `.includes(` ${pattern} `);
};
const refusal = (reason: string) => ({
  outcome: "abstain" as const,
  reason,
  candidates: [] as const,
});

function verifyRequest(q: TechniqueRequest) {
  if (
    typeof q.text !== "string" ||
    q.text.length > 800 ||
    !q.text.isWellFormed() ||
    /\p{C}/u.test(q.text) ||
    !TARGETS.includes(q.target) ||
    !Array.isArray(q.inputs) ||
    q.inputs.length > INPUTS.length ||
    !q.inputs.every((i: unknown) => INPUTS.some((input) => input === i)) ||
    !Number.isSafeInteger(q.maxWork) ||
    q.maxWork < 1 ||
    q.maxWork > 1000 ||
    !["f32", "f64"].includes(q.precision) ||
    (q.ranker !== undefined && !["lexical", "facets", "hybrid"].includes(q.ranker)) ||
    (q.features !== undefined &&
      (!Array.isArray(q.features) ||
        q.features.length > FEATURES.length ||
        !q.features.every((feature: unknown) => FEATURES.some((valid) => valid === feature))))
  )
    throw new Error("invalid_technique_request");
}

export function diagramDigest(diagram: Diagram) {
  if (
    !isPlainObject(diagram) ||
    Object.keys(diagram).length !== 2 ||
    typeof diagram.id !== "string" ||
    !/^[a-z0-9-]{1,80}$/u.test(diagram.id) ||
    !Array.isArray(diagram.marks) ||
    diagram.marks.length < 1 ||
    diagram.marks.length > 128 ||
    !diagram.marks.every((mark: unknown) => {
      if (!isPlainObject(mark) || Object.keys(mark).length !== 3) return false;
      const x = mark["x"],
        y = mark["y"],
        kind = mark["kind"];
      return (
        typeof kind === "string" &&
        ["line", "point", "triangle", "closed"].includes(kind) &&
        typeof x === "number" &&
        typeof y === "number" &&
        x >= 0 &&
        x <= 1 &&
        y >= 0 &&
        y <= 1
      );
    })
  )
    throw new Error("invalid_diagram");
  return structuredDigest("technique-diagram/1", diagram);
}

type Gate = ReturnType<typeof prepareRights>;
function diagramFeatures(diagram: Diagram, graph: RightsGraph, at: string, gate: Gate) {
  const digest = diagramDigest(diagram);
  if (
    !graph.nodes.some((node) => node.id === diagram.id && node.digest === digest) ||
    gate.decide({ subject: diagram.id, purpose: "image-study", at }).outcome !== "eligible"
  )
    return null;
  const count = (kind: Diagram["marks"][number]["kind"]) =>
    diagram.marks.filter((mark) => mark.kind === kind).length;
  if (count("triangle") >= 3) return ["mesh"] as const;
  if (count("closed") >= 4) return ["cells"] as const;
  if (count("point") >= 4) {
    const points = diagram.marks.filter((mark) => mark.kind === "point");
    const separated = points.every((a, i) =>
      points.slice(i + 1).every((b) => Math.hypot(a.x - b.x, a.y - b.y) >= 0.06),
    );
    if (separated) return ["spacing"] as const;
  }
  return [];
}

function lexicalScore(card: Card, tokens: Set<string>) {
  const vocabulary = words(
    [card.title, card.family, ...Object.values(card.topics).flat()].join(" "),
  );
  return [...tokens].filter((word) => vocabulary.has(word) && word.length > 2).length;
}

/** All approvals and permissions are checked before any candidate is ranked or surfaced. */
export function retrieveTechniques(
  library: Library,
  request: TechniqueRequest,
  access: TechniqueAccess,
  query: Query = {},
  diagram?: Diagram,
  raster?: RasterEvidence,
) {
  verifyRequest(request);
  if (query.target !== undefined && query.target !== request.target)
    return refusal("runtime_target_mismatch");
  const rights = prepareRights(access.graph);
  const observed =
    diagram === undefined ? [] : diagramFeatures(diagram, access.graph, access.at, rights);
  if (observed === null) return refusal("diagram_rights_unavailable");
  if (diagram !== undefined && raster !== undefined) return refusal("multiple_visual_references");
  const frame = raster === undefined ? undefined : inspectRaster(raster, access.graph, access.at);
  if (frame === null) return refusal("raster_evidence_unavailable");
  if (frame?.observation === "fully-transparent")
    return { ...refusal("fully_transparent_reference"), visualEvidence: frame };
  const visual =
    frame?.observation === "separated-islands"
      ? ["spacing" as const]
      : frame?.observation === "mixed-opacity"
        ? ["opacity" as const]
        : [];
  const literal = phraseText(request.text);
  const matches = matchFeatures(literal, request.features ?? [], [...observed, ...visual]);
  if (
    ["optical-motion", "four-dimensional-section", "animated-volume"].some((feature) =>
      matches.has(feature as Feature),
    )
  )
    return refusal("requested_capability_unavailable");
  const tokens = words(request.text);
  const libraryQuery = Object.fromEntries(
    Object.entries(query).filter(([key]) => key !== "text"),
  ) as Query;
  const selected = eligibleMethods(library, { ...libraryQuery, target: request.target });
  const vocabulary = new Map(library.sources.map((source) => [source.id, source]));
  const rightsNodes = new Map(access.graph.nodes.map((node) => [node.id, node]));
  const profileById = new Map(PROFILES.map((profile) => [profile.id, profile]));
  const candidates = selected
    .flatMap(({ card, digest }) => {
      const profile = profileById.get(card.id);
      if (
        profile === undefined ||
        !profile.targets.includes(request.target) ||
        !profile.inputs.every((i) => request.inputs.includes(i)) ||
        profile.work > request.maxWork ||
        (profile.precision === "f64" && request.precision === "f32") ||
        rightsNodes.get(card.id)?.digest !== digest ||
        rights.decide({ subject: card.id, purpose: "index", at: access.at }).outcome !==
          "eligible" ||
        rights.decide({ subject: card.id, purpose: "cite", at: access.at }).outcome !== "eligible"
      )
        return [];
      const lexical = lexicalScore(card, tokens);
      const facet = matches.has(profile.cue);
      const score =
        request.ranker === "lexical"
          ? lexical
          : request.ranker === "facets"
            ? Number(facet)
            : Number(facet) * 8 + lexical;
      if (score === 0 || (!facet && request.ranker !== "lexical")) return [];
      const citations = card.sources
        .filter((s) => s.role !== "history")
        .map(({ id, role }) => {
          const source = vocabulary.get(id);
          if (source === undefined) throw new Error("technical_source_missing");
          return {
            id,
            role,
            locator: source.locator,
            revision: source.version,
            access: source.checked.how,
          };
        });
      const display = rights.decide({ subject: card.id, purpose: "display", at: access.at });
      return [
        {
          card: card.id,
          digest,
          score,
          cue: profile.cue,
          confidence: "reviewed-method-match" as const,
          complexity: card.complexity,
          precision: profile.precision,
          workUnits: profile.work,
          assetPermission: "none" as const,
          citations,
          controls: [profile.control],
          recipe: {
            schema: "technique-recipe-intent/1" as const,
            method: card.id,
            target: request.target,
            parameters: { [profile.control.name]: profile.control.initial },
          },
          repairHint: {
            diagnosis: card.oracle.counterexample,
            adjustment: profile.repair,
            fallback: profile.fallback,
          },
          exampleDisplay: display.outcome,
        },
      ];
    })
    .sort((a, b) => b.score - a.score || a.workUnits - b.workUnits || a.card.localeCompare(b.card));
  return candidates.length === 0
    ? {
        ...refusal("eligible_evidence_missing"),
        ...(frame === undefined ? {} : { visualEvidence: frame }),
      }
    : {
        outcome: "found" as const,
        reason: null,
        candidates: candidates.slice(0, 3),
        ...(frame === undefined ? {} : { visualEvidence: frame }),
      };
}

function matchFeatures(text: string, requested: readonly Feature[], observed: readonly Feature[]) {
  return new Set([
    ...requested,
    ...observed,
    ...FEATURES.filter((feature) => ALIASES[feature].some((alias) => cueMatch(text, alias))),
  ]);
}
