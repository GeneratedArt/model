import { structuredDigest } from "../../../packages/contracts/src/index.ts";

const GLYPHS: Readonly<Record<string, number>> = {
  A: 0.72,
  V: 0.72,
  E: 0.63,
  " ": 0.32,
  א: 0.76,
  ב: 0.72,
  "\u0301": 0,
};
export const FIXTURE_FONT = {
  name: "Rendering Lab Stroke Study",
  revision: 1,
  baseline: 0.8,
  rights: ["layout", "outline"],
} as const;
const outlines: Readonly<Record<string, string>> = {
  A: "M.04 0L.31 -.72L.58 0H.48L.40 -.21H.22L.14 0ZM.26 -.31H.37L.31 -.51Z",
  V: "M.04 -.72H.15L.31 -.17L.50 -.72H.61L.36 0H.25Z",
  E: "M.08 0V-.72H.56V-.62H.20V-.43H.48V-.33H.20V-.1H.56V0Z",
  א: "M.08 -.58L.58 -.1L.5 0L.01 -.51ZM.08 -.31L.18 -.26L.12 0H.01ZM.40 -.34L.49 -.57H.59L.49 -.26Z",
  ב: "M.09 -.60H.61V-.11H.69V0H.04V-.11H.49V-.49H.09Z",
  " ": "",
};
interface GlyphPlacement {
  character: string;
  x: number;
  baseline: number;
  advance: number;
  combining: boolean;
}
const glyphOutline = (glyph: GlyphPlacement, size: number) =>
  `<path fill-rule="evenodd" transform="translate(${glyph.x} ${glyph.baseline}) scale(${size})" d="${outlines[glyph.character] ?? ""}${glyph.combining ? "M.26 -.78L.40 -.91L.47 -.85L.31 -.74Z" : ""}"/>`;

export type TextRun = { readonly direction: "ltr" | "rtl"; readonly text: string };
export function typeProof(
  runs: readonly TextRun[],
  options: {
    readonly size: number;
    readonly revision: number;
    readonly mode: "layout" | "outline" | "embed";
    readonly licensed: boolean;
  },
) {
  if (!options.licensed) throw new Error("font_rights_missing");
  if (
    options.revision !== FIXTURE_FONT.revision ||
    !["layout", "outline", "embed"].includes(options.mode) ||
    !Number.isFinite(options.size) ||
    options.size < 1 ||
    options.size > 72 ||
    runs.length > 16
  )
    throw new Error("font_or_type_budget");
  if (options.mode === "embed") throw new Error("font_embedding_unsupported");
  let x = 0;
  const placements: GlyphPlacement[] = [];
  for (const run of runs) {
    if (!["ltr", "rtl"].includes(run.direction) || run.text.length > 64 || !run.text.isWellFormed())
      throw new Error("unresolved_text_direction");
    const letters = Array.from(run.text);
    const graphemes: string[][] = [];
    for (const letter of letters) {
      if (letter === "\u0301") {
        const base = graphemes.at(-1);
        if (base === undefined || base.length !== 1 || base[0] !== "E")
          throw new Error("unshaped_combining_mark");
        base.push(letter);
      } else if (GLYPHS[letter] === undefined) throw new Error("missing_fixture_glyph");
      else {
        const rtl = letter === "א" || letter === "ב";
        if (letter !== " " && rtl !== (run.direction === "rtl"))
          throw new Error("unresolved_text_direction");
        graphemes.push([letter]);
      }
    }
    const ordered = run.direction === "rtl" ? [...graphemes].reverse() : graphemes;
    let previous: string | undefined;
    for (const letters of ordered) {
      const base = letters[0],
        advance = base === undefined ? undefined : GLYPHS[base];
      if (base === undefined || advance === undefined) continue;
      if (previous === "A" && base === "V") x -= 0.08 * options.size;
      placements.push({
        character: base,
        x,
        baseline: FIXTURE_FONT.baseline * options.size,
        advance: advance * options.size,
        combining: letters.length > 1,
      });
      x += advance * options.size;
      previous = base;
    }
  }
  const outlineSvg =
    options.mode === "outline"
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="${x + 0.2}" height="${1.25 * options.size}" viewBox="0 ${-0.15 * options.size} ${x + 0.2} ${1.25 * options.size}">${placements.map((glyph) => glyphOutline(glyph, options.size)).join("")}</svg>\n`
      : null;
  return {
    placements,
    outlineSvg,
    advance: x,
    id: structuredDigest("vector-output/v1/synthetic-font", FIXTURE_FONT),
    outlineDigest:
      outlineSvg === null ? null : structuredDigest("vector-output/v1/outline", outlineSvg),
    representation: "explicit-direction-box-metrics",
    printReady: false,
  };
}

interface TypeLine {
  readonly runs: readonly TextRun[];
  readonly size: number;
  readonly align: "start" | "center" | "end";
}

/** Compose independently editable outlined lines with a fixed page measure and explicit leading. */
export function composeType(
  lines: readonly TypeLine[],
  options: {
    readonly width: number;
    readonly margin: number;
    readonly gap: number;
    readonly licensed: boolean;
  },
) {
  const { width, margin, gap, licensed } = options;
  if (
    lines.length < 1 ||
    lines.length > 12 ||
    ![width, margin, gap].every(Number.isFinite) ||
    width < 24 ||
    width > 1000 ||
    margin < 0 ||
    margin >= width / 2 ||
    gap < 0 ||
    gap > 72
  )
    throw new Error("invalid_type_composition");
  const measure = width - 2 * margin;
  let y = margin;
  const placements = lines.map((line) => {
    if (!["start", "center", "end"].includes(line.align)) throw new Error("invalid_type_alignment");
    const proof = typeProof(line.runs, {
      size: line.size,
      revision: FIXTURE_FONT.revision,
      mode: "layout",
      licensed,
    });
    if (proof.advance <= 0 || proof.advance > measure) throw new Error("type_line_overflow");
    const free = measure - proof.advance;
    const inset = margin + (line.align === "center" ? free / 2 : line.align === "end" ? free : 0);
    const baseline = y + 0.95 * line.size;
    y += 1.25 * line.size + gap;
    return {
      size: line.size,
      align: line.align,
      advance: proof.advance,
      baseline,
      glyphs: proof.placements.map((glyph) => ({ ...glyph, x: glyph.x + inset, baseline })),
    };
  });
  const height = y - gap + margin;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${placements
    .map(
      (line, i) =>
        `<g id="line-${i + 1}">${line.glyphs.map((glyph) => glyphOutline(glyph, line.size)).join("")}</g>`,
    )
    .join("")}</svg>\n`;
  return {
    svg,
    width,
    height,
    lines: placements,
    source: structuredDigest("vector-output/v1/type-composition", placements),
    printReady: false,
  };
}
