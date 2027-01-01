import { inspectComposition, type Box, type Composition, type Layer } from "./composition.ts";

export interface LayoutBrief {
  readonly approvedBrief: string;
  readonly medium: "raster" | "svg";
  readonly dimensions: readonly [number, number];
  readonly seed: number;
  readonly palette: Composition["palette"];
  readonly excluded: Composition["excluded"];
  readonly background: string;
  readonly groups: readonly {
    readonly subject: string;
    readonly count: number;
    readonly within: Box;
    readonly axis: "row" | "column";
    readonly kind: "rect" | "ellipse";
    readonly ink: string;
    readonly locked: boolean;
  }[];
  readonly copy: readonly {
    readonly id: string;
    readonly text: string;
    readonly within: Box;
    readonly ink: string;
  }[];
  readonly clear: readonly Box[];
}

/** The approved brief port converts explicit counts and layout roles into an editable plan. */
export function deriveLayout(brief: LayoutBrief, approved: (digest: string) => boolean) {
  if (
    !approved(brief.approvedBrief) ||
    !["raster", "svg"].includes(brief.medium) ||
    brief.groups.length + brief.copy.length > 32
  )
    throw new Error("layout_brief_unapproved");
  const counts: Record<string, number> = {};
  const layers: Layer[] = [];
  for (const group of brief.groups) {
    if (
      !/^[a-z][a-z0-9-]{0,40}$/u.test(group.subject) ||
      Object.hasOwn(counts, group.subject) ||
      !Number.isSafeInteger(group.count) ||
      group.count < 1 ||
      layers.length + group.count > 32 ||
      !["row", "column"].includes(group.axis)
    )
      throw new Error("invalid_layout_group");
    counts[group.subject] = group.count;
    const [x, y, width, height] = group.within;
    const row = group.axis === "row";
    const step = (row ? width : height) / group.count;
    for (let i = 0; i < group.count; i++) {
      const along = (i + 0.12) * step;
      const bounds: Box = row
        ? [x + along, y, step * 0.76, height]
        : [x, y + along, width, step * 0.76];
      layers.push({
        id: `${group.subject}-${i + 1}`,
        subject: group.subject,
        bounds,
        ink: group.ink,
        z: layers.length,
        opacity: 1,
        locked: group.locked,
        mask: null,
        edge: "crisp",
        depth: 0,
        shape: { kind: group.kind },
      });
    }
  }
  for (const copy of brief.copy)
    layers.push({
      id: copy.id,
      subject: "copy",
      bounds: copy.within,
      ink: copy.ink,
      z: layers.length,
      opacity: 1,
      locked: true,
      mask: null,
      edge: "crisp",
      depth: 0,
      shape: { kind: "copy", text: copy.text },
    });
  const plan: Composition = {
    version: 1,
    approvedBrief: brief.approvedBrief,
    width: brief.dimensions[0],
    height: brief.dimensions[1],
    seed: brief.seed,
    palette: brief.palette,
    excluded: brief.excluded,
    background: brief.background,
    layers,
    relations: [],
    counts,
    clear: brief.clear,
  };
  return {
    plan,
    layout: inspectComposition(plan).digest,
    route: brief.medium === "svg" ? ("code-vector" as const) : ("code-raster" as const),
  };
}
