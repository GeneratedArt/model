import {
  requireApproved,
  semanticControls,
  type ApprovedBrief,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { deriveLayout } from "./layout.ts";
import { inspectComposition, type Box, type Composition } from "./composition.ts";

const INK: Readonly<Record<string, string>> = {
  blue: "#82b4ff",
  red: "#e26368",
  green: "#78d6a5",
  white: "#f5f2e9",
  black: "#142234",
  gold: "#e4b058",
  violet: "#be9fea",
  orange: "#f39a53",
};
const colour = (role: string) => {
  const value = Object.hasOwn(INK, role) ? INK[role] : undefined;
  if (value === undefined) throw new Error("unsupported_brief_colour");
  return value;
};

export interface ApprovedImageOptions {
  readonly medium: "raster" | "svg";
  readonly dimensions: readonly [number, number];
  readonly seed: number;
  readonly copy?: string;
}

/** Translate a bounded reviewed image vocabulary. Artist copy is supplied as its own layer. */
export function planApprovedImage(input: ApprovedBrief, options: ApprovedImageOptions) {
  const approval = requireApproved(input);
  const controls = semanticControls(approval.brief);
  const [width, height] = options.dimensions;
  const count = controls.subjectCount;
  const aspect = controls.aspect?.toString().split(":").map(Number);
  if (
    typeof count !== "number" ||
    count < 1 ||
    count > 12 ||
    (controls.dimensions !== undefined && controls.dimensions !== 2) ||
    (controls.widthPx !== undefined && controls.widthPx !== width) ||
    (controls.heightPx !== undefined && controls.heightPx !== height) ||
    (aspect !== undefined && width * (aspect[1] ?? 0) !== height * (aspect[0] ?? 0)) ||
    ![undefined, "sparse", "left_of_centre", "orbit"].includes(
      typeof controls.composition === "string" ? controls.composition : undefined,
    ) ||
    ![undefined, "circle", "point"].includes(
      typeof controls.geometry === "string" ? controls.geometry : undefined,
    ) ||
    controls.centreFixed === true ||
    controls.opacityPercent === 0
  )
    throw new Error("unsupported_approved_image_layout");

  const listed = Array.isArray(controls.palette) ? (controls.palette as readonly string[]) : [];
  const excluded = Array.isArray(controls.excludedColours)
    ? (controls.excludedColours as readonly string[])
    : [];
  const selected =
    listed.length > 0
      ? listed
      : ["blue", "green", "gold", "white"].filter((name) => !excluded.includes(name));
  const ground = ["black", "white", "violet"].find(
    (name) => !excluded.includes(name) && !selected.includes(name),
  );
  if (ground === undefined || selected.length === 0) throw new Error("image_palette_needs_review");

  const orbit = controls.composition === "orbit";
  const centredClear = controls.centreEmpty === true;
  const clear: readonly Box[] = centredClear ? [[0.43, 0.42, 0.14, 0.16]] : [];
  const y = centredClear ? 0.62 : 0.46;
  const row: Box =
    controls.composition === "left_of_centre" ? [0.09, y, 0.39, 0.11] : [0.12, y, 0.76, 0.11];
  const lead = selected[0];
  if (lead === undefined) throw new Error("image_palette_needs_review");
  const plan = deriveLayout(
    {
      approvedBrief: approval.approvedDigest,
      medium: options.medium,
      dimensions: options.dimensions,
      seed: options.seed,
      palette: Object.fromEntries([...selected, ground].map((ink) => [ink, colour(ink)])),
      excluded: excluded.map(colour),
      background: ground,
      groups: [
        {
          subject: "form",
          count,
          within: row,
          axis: "row",
          kind: "ellipse",
          ink: lead,
          locked: false,
        },
      ],
      copy:
        options.copy === undefined
          ? []
          : [{ id: "title", text: options.copy, within: [0.08, 0.075, 0.84, 0.11], ink: lead }],
      clear,
    },
    (digest) => digest === approval.approvedDigest,
  ).plan;
  const circles = plan.layers.filter(({ subject }) => subject === "form");
  const diameter = Math.min(
    controls.geometry === "point" ? 0.037 : 0.118,
    ((row[2] * width) / height / count) * 0.7,
  );
  const built: Composition = {
    ...plan,
    layers: plan.layers.map((layer) => {
      if (layer.subject !== "form") return layer;
      const i = circles.indexOf(layer);
      const phase = (i / count) * Math.PI * 2 - Math.PI / 2;
      const [x, y, w, h] = layer.bounds;
      const cx = orbit ? 0.5 + Math.cos(phase) * 0.31 : x + w / 2;
      const cy = orbit ? 0.54 + Math.sin(phase) * 0.235 : y + h / 2;
      const dx = (diameter * height) / width;
      return {
        ...layer,
        bounds: [cx - dx / 2, cy - diameter / 2, dx, diameter],
        opacity: typeof controls.opacityPercent === "number" ? controls.opacityPercent / 100 : 1,
        ink: selected[i % selected.length] ?? lead,
      };
    }),
  };
  return {
    plan: built,
    digest: inspectComposition(built).digest,
    route: options.medium === "svg" ? ("code-vector" as const) : ("code-raster" as const),
    decisions: {
      approvedBrief: approval.approvedDigest,
      approvedControls: approval.brief.features.filter(({ field }) =>
        [
          "subjectCount",
          "palette",
          "excludedColours",
          "composition",
          "centreEmpty",
          "geometry",
          "aspect",
          "widthPx",
          "heightPx",
          "opacityPercent",
        ].includes(field),
      ),
      inferredGround: ground,
      inferredPrimitive: controls.geometry === undefined ? "ellipse" : null,
    },
  };
}
