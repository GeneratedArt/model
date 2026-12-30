import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  type ApprovedBrief,
  requireApproved,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";

const structures = [
  {
    id: "flow-lines",
    concept: "Decaying currents trace the space left by the disturbance.",
    hierarchy: "sweeping_contours",
    negativeSpace: "channels",
    motif: "line",
    motionLaw: "exponential_decay",
    algorithm: "streamline",
    control: "curvature",
    schematic: "Bent lines gather, then thin into the surrounding space.",
  },
  {
    id: "point-field",
    concept: "Isolated marks suspend the scene between intermittent pulses.",
    hierarchy: "scattered_clusters",
    negativeSpace: "gaps",
    motif: "point",
    motionLaw: "staggered_intervals",
    algorithm: "point_field",
    control: "spacing",
    schematic: "Small groups of marks alternate with broad gaps.",
  },
  {
    id: "folded-forms",
    concept: "Creases hold tension and release it through successive folds.",
    hierarchy: "nested_planes",
    negativeSpace: "fold_voids",
    motif: "folded_surface",
    motionLaw: "hinged_easing",
    algorithm: "fold_net",
    control: "fold_angle",
    schematic: "Planes meet along hinges and open away from one another.",
  },
] as const;
type Structure = Omit<(typeof structures)[number], "hierarchy"> & {
  readonly hierarchy: (typeof structures)[number]["hierarchy"];
};

export interface Direction {
  readonly structure: Structure;
  readonly briefDigest: string;
  readonly mood: string | null;
  readonly colourRelation: "shared_palette" | "tonal";
  readonly sound: "silent";
  readonly interaction: "inherited" | "none";
  readonly rationale: readonly {
    readonly field: string;
    readonly span: readonly [number, number] | null;
  }[];
}

export interface Selection {
  readonly approved: ApprovedBrief;
  readonly direction: Direction;
  readonly digest: string;
}

export function alternatives(input: ApprovedBrief): {
  readonly directions: Direction[];
  readonly limit: string | null;
} {
  const { brief, semanticDigest } = requireApproved(input);
  const values = semanticControls(brief);
  const choices = structures.filter(
    ({ motif }) =>
      values.geometry === undefined ||
      values.geometry === motif ||
      values.geometry === "circle" ||
      values.geometry === "cube",
  );
  const rationale = brief.features
    .filter(({ field }) =>
      ["intention", "atmosphere", "geometry", "composition", "motion"].includes(field),
    )
    .map(({ field, sourceSpan }) => ({ field, span: sourceSpan }));
  return {
    directions: choices.map((structure) => ({
      structure,
      briefDigest: semanticDigest,
      mood: typeof values.atmosphere === "string" ? values.atmosphere : null,
      colourRelation: values.palette === undefined ? "tonal" : "shared_palette",
      sound: "silent",
      interaction: values.interaction === undefined ? "none" : "inherited",
      rationale,
    })),
    limit: choices.length < structures.length ? "locked_geometry_limits_structures" : null,
  };
}

export function selectDirection(
  approved: ApprovedBrief,
  id: Structure["id"],
  borrowHierarchyFrom?: Structure["id"],
): Selection {
  const checked = requireApproved(approved);
  const options = alternatives(checked).directions;
  const direction = options.find(({ structure }) => structure.id === id);
  if (!direction) throw new Error("direction_unavailable");
  if (borrowHierarchyFrom !== undefined) {
    if (semanticControls(checked.brief).composition !== undefined)
      throw new Error("composition_locked");
    const donor = options.find(({ structure }) => structure.id === borrowHierarchyFrom);
    if (!donor) throw new Error("direction_unavailable");
    // Only the hierarchy can be borrowed. Its conceptual rationale and other operations stay with the selection.
    return bindSelection(
      checked,
      structuredClone({
        ...direction,
        structure: { ...direction.structure, hierarchy: donor.structure.hierarchy },
      }),
    );
  }
  return bindSelection(checked, direction);
}

function bindSelection(approved: ApprovedBrief, direction: Direction): Selection {
  return {
    approved,
    direction,
    digest: structuredDigest("art-direction/v1/selection", {
      approval: approved.approvedDigest,
      direction,
    }),
  };
}

export function requireSelection(value: Selection): Selection {
  const { structure } = value.direction;
  const options = alternatives(value.approved).directions;
  const original = options.find((option) => option.structure.id === structure.id);
  if (!original) throw new Error("direction_unavailable");
  const donor =
    structure.hierarchy === original.structure.hierarchy
      ? undefined
      : options.find((option) => option.structure.hierarchy === structure.hierarchy)?.structure.id;
  const current = selectDirection(value.approved, structure.id, donor);
  if (
    current.digest !== value.digest ||
    structuredDigest("art-direction/v1/direction", current.direction) !==
      structuredDigest("art-direction/v1/direction", value.direction)
  )
    throw new Error("stale_direction");
  return current;
}
