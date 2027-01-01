import { structuredDigest } from "../../../../packages/contracts/src/index.ts";
import {
  type ApprovedBrief,
  type CreativeBrief,
  type Feature,
  type Field,
  conflicting,
  requireApproved,
  validateBrief,
} from "./brief.ts";

const GROUPS = {
  subject: ["subject", "geometry", "subjectCount"],
  composition: ["composition", "centreFixed", "centreEmpty", "viewpoint"],
  appearance: ["palette", "excludedColours", "material", "roughnessPercent", "opacityPercent"],
  affect: ["intention", "atmosphere", "emotionalIntent"],
  movement: [
    "motion",
    "outerSpeed",
    "startStill",
    "durationMs",
    "frameRate",
    "rhythm",
    "loop",
    "flashing",
  ],
  output: ["dimensions", "aspect", "widthPx", "heightPx", "deliverables", "target", "budgetMs"],
  interaction: ["interaction"],
} as const satisfies Record<string, readonly Field[]>;
type Group = keyof typeof GROUPS;
type IntentValue = Feature["value"];

export interface ArtisticIntentV1 {
  readonly schema: "generatedart.artistic-intent/v1";
  readonly status: "draft" | "approved";
  readonly revision: number;
  readonly locale: string;
  readonly inputMode: CreativeBrief["source"]["mode"];
  readonly sourceDigest: string;
  readonly approvalDigest: string | null;
  readonly semanticDigest: string | null;
  readonly controls: Readonly<Record<Group, Readonly<Partial<Record<Field, IntentValue>>>>>;
  readonly provenance: readonly Omit<Feature, "value">[];
  readonly locked: readonly Field[];
  readonly unresolved: CreativeBrief["open"];
}

function project(brief: CreativeBrief, approval: ApprovedBrief | null): ArtisticIntentV1 {
  const present = brief.features.filter(
    ({ origin }) => origin !== "unresolved" && origin !== "rejected",
  );
  const controls = Object.fromEntries(
    (Object.entries(GROUPS) as [Group, readonly Field[]][]).map(([group, fields]) => [
      group,
      Object.fromEntries(
        present
          .filter(({ field }) => fields.includes(field))
          .map(({ field, value }) => [
            field,
            typeof value === "object" && value !== null ? value.toSorted() : value,
          ]),
      ),
    ]),
  ) as ArtisticIntentV1["controls"];
  const unresolved = brief.open.slice();
  if (conflicting(brief) && !unresolved.some(({ kind }) => kind === "conflict")) {
    unresolved.push({ kind: "conflict", span: null });
  }
  return {
    schema: "generatedart.artistic-intent/v1",
    status: approval === null ? "draft" : "approved",
    revision: brief.revision,
    locale: brief.source.language,
    inputMode: brief.source.mode,
    sourceDigest: brief.source.digest,
    approvalDigest: approval?.approvedDigest ?? null,
    semanticDigest: approval?.semanticDigest ?? null,
    controls,
    provenance: structuredClone(
      brief.features.map(({ field, origin, sourceSpan, confidence }) => ({
        field,
        origin,
        sourceSpan,
        confidence,
      })),
    ),
    locked: present
      .filter(({ origin }) => origin === "explicit" || origin === "corrected")
      .map(({ field }) => field)
      .sort(),
    unresolved: structuredClone(unresolved),
  };
}

export function previewArtisticIntent(brief: CreativeBrief): ArtisticIntentV1 {
  return project(validateBrief(brief), null);
}

export function artisticIntent(approval: ApprovedBrief): ArtisticIntentV1 {
  const reviewed = requireApproved(approval);
  return project(reviewed.brief, reviewed);
}

/** Downstream readers bind the projected version to the exact approved brief. */
export function requireArtisticIntent(
  candidate: unknown,
  approval: ApprovedBrief,
): ArtisticIntentV1 {
  const expected = artisticIntent(approval);
  const namespace = "generatedart.artistic-intent/v1";
  if (structuredDigest(namespace, candidate) !== structuredDigest(namespace, expected))
    throw new Error("stale_or_invalid_artistic_intent");
  return expected;
}
