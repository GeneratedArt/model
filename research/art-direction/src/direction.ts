import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  type ApprovedBrief,
  type Field,
  requireApproved,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { artisticIntent } from "../../../native/contracts/src/artist-brief/intent.ts";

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
type Structure = Omit<
  (typeof structures)[number],
  "hierarchy" | "motionLaw" | "concept" | "schematic"
> & {
  readonly hierarchy: (typeof structures)[number]["hierarchy"];
  readonly motionLaw:
    (typeof structures)[number]["motionLaw"] | "stationary" | "continuous_drift" | "repeated_pulse";
  readonly concept: string;
  readonly schematic: string;
};

const metaphorReadings = {
  quiet_storm: {
    "flow-lines": "Held turbulence leaves contours that settle outward.",
    "point-field": "Residual energy appears as sparse, interrupted clusters.",
    "folded-forms": "Creased surfaces carry tension even as the composition opens.",
  },
  after_storm: {
    "flow-lines": "A few remaining currents make the empty channels readable.",
    "point-field": "Long gaps between clusters make each last mark feel deliberate.",
    "folded-forms": "Folded planes leave sheltered pockets of negative space.",
  },
} as const;

const rationaleFor: Partial<Record<Field, string>> = {
  intention: "This phrase is a creative cue for the structure. Other readings remain available.",
  emotionalIntent:
    "This describes the intended experience. It does not prescribe a universal visual mapping.",
  atmosphere: "Keep the requested atmosphere while the motif and construction vary.",
  geometry: "The requested geometry restricts eligible structures.",
  composition: "Use the artist's composition in place of the proposed hierarchy.",
  motion: "The explicit motion takes precedence over suggested behavior.",
  palette: "Apply the same requested palette to every proposed structure.",
  excludedColours: "Retain these colour exclusions for every structure.",
  subjectCount: "Keep the same number of subjects across comparisons.",
  centreFixed: "Keep the centre fixed when testing movement of other parts.",
  centreEmpty: "Keep the centre clear when arranging the subjects.",
  material: "Retain the requested material as the surface specification.",
};

export interface Direction {
  readonly structure: Structure;
  readonly briefDigest: string;
  readonly mood: string | null;
  readonly colourRelation: "shared_palette" | "tonal";
  readonly sound: "silent";
  readonly interaction: "inherited" | "none";
  readonly rationale: readonly {
    readonly field: Field;
    readonly span: readonly [number, number] | null;
    readonly origin: string;
    readonly explanation: string;
  }[];
  readonly proposals: readonly ("construction" | "layout" | "motion" | "tonal_relation")[];
  readonly borrowedHierarchy: Structure["id"] | null;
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
  const rationale = brief.features.flatMap(({ field, sourceSpan, origin }) => {
    const explanation = rationaleFor[field];
    return explanation === undefined || origin === "rejected"
      ? []
      : [{ field, span: sourceSpan, origin, explanation }];
  });
  const reading =
    values.intention === "quiet_storm" || values.intention === "after_storm"
      ? metaphorReadings[values.intention]
      : null;
  const motionLaw =
    values.motion === "still"
      ? "stationary"
      : values.motion === "drift"
        ? "continuous_drift"
        : values.motion === "pulse"
          ? "repeated_pulse"
          : values.motion === "unfold"
            ? "hinged_easing"
            : null;
  const proposals: Direction["proposals"][number][] = ["construction"];
  if (values.composition === undefined) proposals.push("layout");
  if (values.motion === undefined) proposals.push("motion");
  if (values.palette === undefined) proposals.push("tonal_relation");
  return {
    directions: choices.map((structure) => ({
      structure: {
        ...structure,
        concept: reading?.[structure.id] ?? structure.concept,
        motionLaw: motionLaw ?? structure.motionLaw,
        schematic:
          motionLaw === null
            ? structure.schematic
            : `Use the ${structure.motif} motif with ${motionLaw.replaceAll("_", " ")} motion.`,
      },
      briefDigest: semanticDigest,
      mood: typeof values.atmosphere === "string" ? values.atmosphere : null,
      colourRelation: values.palette === undefined ? "tonal" : "shared_palette",
      sound: "silent",
      interaction: values.interaction === undefined ? "none" : "inherited",
      rationale,
      proposals,
      borrowedHierarchy: null,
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
  if (borrowHierarchyFrom !== undefined && borrowHierarchyFrom !== id) {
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
        borrowedHierarchy: donor.structure.id,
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

/** Downstream companion wire view with the exact selected brief and phrase links. */
export function selectionIntent(selection: Selection) {
  const reviewed = requireSelection(selection);
  return {
    intent: artisticIntent(reviewed.approved),
    direction: reviewed.direction,
    selectionDigest: reviewed.digest,
  } as const;
}
