import {
  isPlainObject,
  sha256,
  structuredDigest,
} from "../../../../packages/contracts/src/index.ts";

export const MEDIA = ["code", "raster", "svg", "scene3d", "video"] as const;
export type Medium = (typeof MEDIA)[number];
export type Origin = "explicit" | "corrected" | "inferred" | "default" | "unresolved" | "rejected";
export type Span = readonly [start: number, end: number];
type Value = string | number | boolean | readonly string[] | null;

const COLOURS = ["red", "blue", "green", "white", "black", "gold", "violet", "orange"] as const;
const oneOf =
  (...values: readonly Value[]) =>
  (value: unknown) =>
    values.some((candidate) => candidate === value);
const integer = (min: number, max: number) => (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const enumeration = (...values: readonly Value[]) => ({ enum: values });
const range = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });
const list = (allowed: readonly string[], maxItems: number) => ({
  type: "array",
  minItems: 1,
  maxItems,
  uniqueItems: true,
  items: { enum: allowed },
});

const fields = {
  intention: enumeration("quiet_storm", "after_storm", "surprise", "study"),
  composition: enumeration("orbit", "left_of_centre", "grid", "sparse", "layered"),
  geometry: enumeration("folded_surface", "line", "point", "circle", "cube"),
  subject: enumeration("bird", "tree", "ribbon", "sphere"),
  subjectCount: range(1, 200),
  centreFixed: enumeration(true, false),
  centreEmpty: enumeration(true, false),
  palette: list(COLOURS, 8),
  excludedColours: list(COLOURS, 8),
  atmosphere: enumeration("quiet", "tense", "playful", "solemn"),
  emotionalIntent: enumeration("hope", "unease", "wonder", "calm"),
  dimensions: enumeration(2, 3),
  motion: enumeration("unfold", "drift", "pulse", "still"),
  outerSpeed: range(1, 4000), // percent of reference motion speed
  startStill: enumeration(true, false),
  durationMs: range(1, 120_000),
  frameRate: range(1, 120),
  loop: enumeration(true, false),
  flashing: enumeration(true, false),
  material: enumeration("paper", "glass", "metal", "ink"),
  roughnessPercent: range(0, 100),
  opacityPercent: range(0, 100),
  rhythm: enumeration("steady", "syncopated", "intermittent"),
  viewpoint: enumeration("top", "front", "orbit"),
  interaction: enumeration("none", "pointer", "keyboard", "navigate"),
  aspect: enumeration("1:1", "4:3", "16:9", "9:16"),
  widthPx: range(1, 8192),
  heightPx: range(1, 8192),
  deliverables: list(MEDIA, 5),
  target: enumeration("p5", "canvas", "svg", "three", "frames"),
  budgetMs: range(1, 1_800_000),
} as const;

export type Field = keyof typeof fields;
export interface Feature {
  readonly field: Field;
  readonly value: Value;
  readonly origin: Origin;
  readonly sourceSpan: Span | null;
  /** Decoder alternatives are evidence, not calibrated probabilities. */
  readonly confidence: "reviewed" | "unavailable";
}

export interface CreativeBrief {
  readonly version: 1;
  readonly revision: number;
  readonly source: {
    readonly digest: string;
    readonly length: number;
    readonly mode: "typed" | "reviewed_voice";
    readonly language: string;
  };
  readonly features: readonly Feature[];
  readonly open: readonly {
    readonly kind: "unparsed" | "unsupported_language" | "conflict";
    readonly span: Span | null;
  }[];
}

export interface ApprovedBrief {
  readonly brief: CreativeBrief;
  readonly semanticDigest: string;
  readonly approvedDigest: string;
}

export const hasField = (field: unknown): field is Field =>
  typeof field === "string" && Object.hasOwn(fields, field);
export function validValue(field: Field, value: unknown): value is Value {
  const rule = fields[field];
  if ("enum" in rule) return rule.enum.some((item) => item === value);
  if ("minimum" in rule) return integer(rule.minimum, rule.maximum)(value);
  return (
    Array.isArray(value) &&
    value.length >= rule.minItems &&
    value.length <= rule.maxItems &&
    new Set(value).size === value.length &&
    Array.from(value).every((item: unknown) => rule.items.enum.some((choice) => choice === item))
  );
}

const ORIGINS = ["explicit", "corrected", "inferred", "default", "unresolved", "rejected"] as const;
const OPEN = ["unparsed", "unsupported_language", "conflict"] as const;
const isOrigin = oneOf(...ORIGINS);
const isOpen = oneOf(...OPEN);
const localePattern = "^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$";
const digestPattern = "^sha256:[a-f0-9]{64}$";
const LANGUAGE = new RegExp(localePattern, "u");
const digest = (value: unknown) =>
  typeof value === "string" && value.length === 71 && new RegExp(digestPattern, "u").test(value);

function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== keys.length) return false;
  return keys.every((key) => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    return property?.enumerable === true && Object.hasOwn(property, "value");
  });
}

function span(value: unknown, length: number): boolean {
  if (value === null) return true;
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [start, end] = value as unknown[];
  return (
    typeof start === "number" &&
    typeof end === "number" &&
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= length
  );
}

export function validateBrief(value: unknown): CreativeBrief {
  if (
    !closed(value, ["version", "revision", "source", "features", "open"]) ||
    value["version"] !== 1 ||
    !integer(1, Number.MAX_SAFE_INTEGER)(value["revision"])
  ) {
    throw new Error("invalid_brief");
  }
  const { source, features, open } = value;
  if (
    !closed(source, ["digest", "length", "mode", "language"]) ||
    !digest(source["digest"]) ||
    typeof source["length"] !== "number" ||
    !integer(1, 4096)(source["length"]) ||
    !oneOf("typed", "reviewed_voice")(source["mode"]) ||
    typeof source["language"] !== "string" ||
    source["language"].match(LANGUAGE)?.[0] !== source["language"] ||
    !Array.isArray(features) ||
    features.length > Object.keys(fields).length ||
    !Array.isArray(open) ||
    open.length > 96
  ) {
    throw new Error("invalid_brief_source");
  }
  const seen = new Set<Field>();
  for (const feature of features as unknown[]) {
    if (
      !closed(feature, ["field", "value", "origin", "sourceSpan", "confidence"]) ||
      !hasField(feature["field"]) ||
      seen.has(feature["field"]) ||
      !isOrigin(feature["origin"]) ||
      !oneOf("reviewed", "unavailable")(feature["confidence"]) ||
      !span(feature["sourceSpan"], source["length"]) ||
      (feature["origin"] === "unresolved"
        ? feature["value"] !== null
        : !validValue(feature["field"], feature["value"])) ||
      (feature["origin"] === "explicit" && feature["sourceSpan"] === null)
    ) {
      throw new Error("invalid_brief_feature");
    }
    seen.add(feature["field"]);
  }
  for (const choice of open as unknown[]) {
    if (
      !closed(choice, ["kind", "span"]) ||
      !isOpen(choice["kind"]) ||
      !span(choice["span"], source["length"])
    ) {
      throw new Error("invalid_brief_choice");
    }
  }
  return value as unknown as CreativeBrief;
}

/** Approved semantics contain only allowlisted controls and locks, with no free text or audio. */
export function semanticControls(brief: CreativeBrief): Partial<Record<Field, Value>> {
  return Object.fromEntries(
    brief.features
      .filter(({ origin }) => origin !== "unresolved" && origin !== "rejected")
      .map(({ field, value }) => [
        field,
        typeof value === "object" && value !== null ? value.toSorted() : value,
      ]),
  );
}

export function conflicting(brief: CreativeBrief): boolean {
  const values = semanticControls(brief);
  const { widthPx, heightPx, aspect, dimensions, deliverables } = values;
  if (typeof widthPx === "number" && typeof heightPx === "number" && typeof aspect === "string") {
    const [w = 0, h = 0] = aspect.split(":").map(Number);
    if (widthPx * h !== heightPx * w) return true;
  }
  if (dimensions === 2 && Array.isArray(deliverables) && deliverables.includes("scene3d"))
    return true;
  return (
    Array.isArray(values.palette) &&
    Array.isArray(values.excludedColours) &&
    values.palette.some((colour: string) =>
      (values.excludedColours as readonly string[]).includes(colour),
    )
  );
}

export function approveBrief(input: CreativeBrief, expectedRevision: number): ApprovedBrief {
  const brief = structuredClone(validateBrief(input));
  if (brief.revision !== expectedRevision) throw new Error("stale_brief");
  if (
    brief.open.length ||
    conflicting(brief) ||
    brief.features.some(({ origin }) => origin === "unresolved")
  ) {
    throw new Error("brief_needs_review");
  }
  if (Object.keys(semanticControls(brief)).length === 0) throw new Error("empty_brief");
  const locks = brief.features
    .filter(({ origin }) => origin === "explicit" || origin === "corrected")
    .map(({ field }) => field)
    .sort();
  return {
    brief,
    semanticDigest: structuredDigest("artist-brief/v1/controls", {
      controls: semanticControls(brief),
      locks,
    }),
    approvedDigest: structuredDigest("artist-brief/v1/revision", brief),
  };
}

export function requireApproved(value: ApprovedBrief): ApprovedBrief {
  const check = approveBrief(value.brief, value.brief.revision);
  if (
    check.semanticDigest !== value.semanticDigest ||
    check.approvedDigest !== value.approvedDigest
  ) {
    throw new Error("stale_approval");
  }
  return check;
}

export function sourceFor(text: string, language: string, mode: CreativeBrief["source"]["mode"]) {
  return { digest: sha256(text), length: text.length, mode, language };
}

export function briefDiff(before: CreativeBrief, after: CreativeBrief) {
  const old = semanticControls(before);
  const next = semanticControls(after);
  return (Object.keys(fields) as Field[])
    .filter((field) => JSON.stringify(old[field]) !== JSON.stringify(next[field]))
    .map((field) => ({ field, before: old[field] ?? null, after: next[field] ?? null }));
}

export function migrateBrief(value: unknown): CreativeBrief {
  // First published version. Future migrations must run before this closed v1 reader.
  return validateBrief(value);
}

function schemaObject(properties: Record<string, unknown>) {
  return {
    type: "object",
    properties,
    additionalProperties: false,
    required: Object.keys(properties),
  };
}

const nullableSpan = {
  anyOf: [{ type: "null" }, { type: "array", minItems: 2, maxItems: 2, items: range(0, 4096) }],
};

/** Wire schema. The reader also checks unique fields, cross-field conflicts and source spans. */
export function creativeBriefSchema() {
  const feature = {
    ...schemaObject({
      field: enumeration(...Object.keys(fields)),
      value: {},
      origin: enumeration(...ORIGINS),
      sourceSpan: nullableSpan,
      confidence: enumeration("reviewed", "unavailable"),
    }),
    if: { properties: { origin: { const: "unresolved" } } },
    then: { properties: { value: { type: "null" } } },
    else: {
      allOf: Object.entries(fields).map(([field, rule]) => ({
        if: { properties: { field: { const: field } } },
        then: { properties: { value: rule } },
      })),
    },
  };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "CreativeBrief v1",
    ...schemaObject({
      version: { const: 1 },
      revision: range(1, Number.MAX_SAFE_INTEGER),
      source: schemaObject({
        digest: { type: "string", minLength: 71, maxLength: 71, pattern: digestPattern },
        length: range(1, 4096),
        mode: enumeration("typed", "reviewed_voice"),
        language: { type: "string", pattern: localePattern },
      }),
      features: { type: "array", maxItems: Object.keys(fields).length, items: feature },
      open: {
        type: "array",
        maxItems: 96,
        items: schemaObject({ kind: enumeration(...OPEN), span: nullableSpan }),
      },
    }),
  };
}
