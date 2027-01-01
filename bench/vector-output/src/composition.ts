import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { contrastRatio } from "../../../packages/field-colour/src/palette.ts";
import { pathData, type Path } from "./vector.ts";

const COLUMNS = 24;
const ROWS = 16;
const PAGE_WIDTH_MM = 25.4;
const PAGE_HEIGHT_MM = (PAGE_WIDTH_MM * ROWS) / COLUMNS;
const HEX = /^#[a-f0-9]{6}$/u;
type Palette = readonly [background: string, bands: string, focus: string];
type Rect = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly layer: "bands" | "focus";
};
export interface Composition {
  readonly version: 1;
  readonly margin: number;
  readonly density: number;
  readonly rhythm: number;
  readonly hierarchy: number;
  readonly balance: number;
  readonly symmetry: "bilateral" | "offset";
  readonly palette: Palette;
}

const within = (value: number, lo: number, hi: number) =>
  Number.isInteger(value) && value >= lo && value <= hi;
const rgb = (colour: string): [number, number, number] => [
  parseInt(colour.slice(1, 3), 16) / 255,
  parseInt(colour.slice(3, 5), 16) / 255,
  parseInt(colour.slice(5, 7), 16) / 255,
];

export function arrangeComposition(spec: Composition) {
  if (
    (spec.version as unknown) !== 1 ||
    !within(spec.margin, 1, 3) ||
    !within(spec.density, 1, 3) ||
    !within(spec.rhythm, 1, 3) ||
    !within(spec.hierarchy, 1, 3) ||
    !within(spec.balance, -3, 3) ||
    !["bilateral", "offset"].includes(spec.symmetry) ||
    (spec.symmetry === "bilateral" && spec.balance !== 0) ||
    spec.margin + (spec.density - 1) * spec.rhythm > 6 ||
    (spec.palette.length as number) !== 3 ||
    !spec.palette.every((value) => HEX.test(value))
  )
    throw new Error("invalid_composition_controls");

  const rectangles: Rect[] = [];
  for (let i = 0; i < spec.density; i++) {
    const y = spec.margin + i * spec.rhythm;
    const inset = spec.margin + i;
    const width = COLUMNS - 2 * inset;
    rectangles.push(
      { id: `upper-${i}`, x: inset, y, width, height: 1, layer: "bands" },
      { id: `lower-${i}`, x: inset, y: ROWS - y - 1, width, height: 1, layer: "bands" },
    );
  }
  const span = 4 + 2 * spec.hierarchy;
  rectangles.push({
    id: "focal-mark",
    x: (COLUMNS - span) / 2 + spec.balance,
    y: 7,
    width: span,
    height: 2,
    layer: "focus",
  });
  const area = rectangles.reduce((sum, r) => sum + r.width * r.height, 0);
  const moment = rectangles.reduce((sum, r) => sum + (r.x + r.width / 2) * r.width * r.height, 0);
  return {
    rectangles,
    geometry: structuredDigest("vector-composition/v1/geometry", rectangles),
    metrics: {
      negativeSpaceShare: 1 - area / (COLUMNS * ROWS),
      horizontalCentroid: moment / area / COLUMNS,
      rhythmRows: spec.rhythm,
      focalShareOfForeground: (span * 2) / area,
      mirrorSymmetric: spec.balance === 0,
      bandContrast: contrastRatio(rgb(spec.palette[0]), rgb(spec.palette[1])),
      focusContrast: contrastRatio(rgb(spec.palette[0]), rgb(spec.palette[2])),
    },
  };
}

function outline({ id, x, y, width, height }: Rect): Path {
  return {
    id,
    start: [x, y],
    closed: true,
    segments: [
      { kind: "line", to: [x + width, y] },
      { kind: "line", to: [x + width, y + height] },
      { kind: "line", to: [x, y + height] },
    ],
  };
}

export function exportComposition(spec: Composition) {
  const { rectangles, geometry, metrics } = arrangeComposition(spec);
  const [ground, bands, focus] = spec.palette;
  const artwork =
    `<rect id="paper" width="24" height="16" fill="${ground}"/>` +
    (
      [
        ["bands", bands],
        ["focus", focus],
      ] as const
    )
      .map(
        ([layer, ink]) =>
          `<g id="${layer}" fill="${ink}">${rectangles
            .filter((r) => r.layer === layer)
            .map((r) => `<path id="${r.id}" d="${pathData(outline(r))}"/>`)
            .join("")}</g>`,
      )
      .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_WIDTH_MM}mm" height="${PAGE_HEIGHT_MM}mm" viewBox="0 0 24 16">${artwork}</svg>\n`;
  return {
    svg,
    geometry,
    metrics,
    artifact: sha256(svg),
    artwork,
    page: {
      width: PAGE_WIDTH_MM,
      height: PAGE_HEIGHT_MM,
      units: "mm",
      crop: [0, 0, PAGE_WIDTH_MM, PAGE_HEIGHT_MM],
      bleed: 0,
    },
    profile: { display: "srgb", iccDigest: null, alpha: "opaque", outputIntent: "screen-proof" },
    printReady: false,
  } as const;
}

export type Region = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};
/** Cell-centre sampling in page coordinates. Overlap is stored separately from the interior crop. */
export function compositionTile(spec: Composition, dpi: number, region: Region, overlap = 0) {
  const width = dpi,
    height = Math.round((dpi * ROWS) / COLUMNS);
  const { x, y } = region;
  if (
    !within(dpi, 36, 600) ||
    !within(overlap, 0, 12) ||
    !within(x, 0, width - 1) ||
    !within(y, 0, height - 1) ||
    !within(region.width, 1, width - x) ||
    !within(region.height, 1, height - y)
  )
    throw new Error("invalid_composition_tile");
  const { rectangles } = arrangeComposition(spec);
  const [ground, bands, focus] = spec.palette;
  const code = (color: string) => rgb(color).map((channel) => Math.round(channel * 255));
  const colours = [code(ground), code(bands), code(focus)] as const;
  const left = Math.max(0, x - overlap),
    top = Math.max(0, y - overlap);
  const right = Math.min(width, x + region.width + overlap);
  const bottom = Math.min(height, y + region.height + overlap);
  const cols = right - left,
    rows = bottom - top;
  const rgba = new Uint8Array(cols * rows * 4);
  for (let row = top; row < bottom; row++) {
    const py = ((row + 0.5) * COLUMNS) / dpi;
    for (let col = left; col < right; col++) {
      const px = ((col + 0.5) * COLUMNS) / width;
      const rect = rectangles.find(
        (r) => r.x <= px && px < r.x + r.width && r.y <= py && py < r.y + r.height,
      );
      const ink = colours[rect?.layer === "focus" ? 2 : rect?.layer === "bands" ? 1 : 0];
      rgba.set([...ink, 255], ((row - top) * cols + col - left) * 4);
    }
  }
  return { x: left, y: top, width: cols, height: rows, dpi, crop: { ...region }, overlap, rgba };
}
