import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  inspectProgram,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import { frameGeometry } from "../../../packages/visual-program/src/reference.ts";
import { compileProject, TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import { encodePng } from "../../../bench/browser/src/png.ts";
import { glyphs, type GlyphBox } from "./glyphs.ts";

export type Box = readonly [x: number, y: number, width: number, height: number];
type Point = readonly [number, number];
export type Shape =
  | { readonly kind: "rect" | "ellipse" }
  | { readonly kind: "polygon"; readonly points: readonly Point[] }
  | { readonly kind: "copy"; readonly text: string }
  | { readonly kind: "procedural"; readonly frame: number; readonly program: VisualProgram };
export interface Layer {
  readonly id: string;
  readonly subject: string;
  readonly bounds: Box;
  readonly ink: string;
  readonly z: number;
  readonly opacity: number;
  readonly locked: boolean;
  readonly mask: Box | null;
  readonly edge: "crisp" | "clipped";
  readonly depth: number;
  readonly shape: Shape;
}
type Relation = {
  readonly kind: "left-of" | "inside" | "disjoint";
  readonly first: string;
  readonly second: string;
  readonly gap: number;
};
export interface Composition {
  readonly version: 1;
  readonly approvedBrief: string;
  readonly width: number;
  readonly height: number;
  readonly seed: number;
  readonly palette: Readonly<Record<string, string>>;
  readonly excluded: readonly string[];
  readonly background: string;
  readonly layers: readonly Layer[];
  readonly relations: readonly Relation[];
  readonly counts: Readonly<Record<string, number>>;
  readonly clear: readonly Box[];
}

const id = /^[a-z][a-z0-9-]{0,47}$/u;
const hex = /^#[a-f0-9]{6}$/u;
const bounded = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max;
const integer = (n: number, min: number, max: number) =>
  Number.isSafeInteger(n) && bounded(n, min, max);
function closed(value: object, names: string) {
  const keys = names.split(" ");
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}
const goodBox = ([x, y, w, h]: Box) =>
  bounded(x, 0, 1) && bounded(y, 0, 1) && bounded(w, 0.001, 1 - x) && bounded(h, 0.001, 1 - y);
const overlap = ([x, y, w, h]: Box, [a, b, c, d]: Box, gap = 0) =>
  x < a + c + gap && x + w + gap > a && y < b + d + gap && y + h + gap > b;
const contains = ([x, y, w, h]: Box, [a, b, c, d]: Box, gap: number) =>
  a + gap <= x && b + gap <= y && x + w + gap <= a + c && y + h + gap <= b + d;
const at = ([x, y, w, h]: Box, u: number, v: number) => u >= x && u < x + w && v >= y && v < y + h;

export function inspectComposition(plan: Composition) {
  if (
    !closed(
      plan,
      "version approvedBrief width height seed palette excluded background layers relations counts clear",
    ) ||
    (plan.version as unknown) !== 1 ||
    !/^sha256:[a-f0-9]{64}$/u.test(plan.approvedBrief) ||
    !integer(plan.width, 16, 2048) ||
    !integer(plan.height, 16, 2048) ||
    plan.width * plan.height > 1_048_576 ||
    !integer(plan.seed, 0, 0xffffffff) ||
    plan.layers.length < 1 ||
    plan.layers.length > 32 ||
    plan.relations.length > 64 ||
    plan.clear.length > 8 ||
    plan.excluded.length > 32
  )
    throw new Error("invalid_composition");
  const colours = Object.entries(plan.palette);
  if (
    !Object.hasOwn(plan.palette, plan.background) ||
    colours.length > 20 ||
    plan.excluded.some((color) => !hex.test(color)) ||
    colours.some(
      ([role, color]) => !id.test(role) || !hex.test(color) || plan.excluded.includes(color),
    ) ||
    plan.clear.some((area) => !goodBox(area))
  )
    throw new Error("invalid_palette_or_clear");
  const subjects = new Map<string, number>();
  const layers = new Map<string, Layer>();
  const order = new Set<number>();
  const paint = (role: string) => {
    const ink = Object.hasOwn(plan.palette, role) ? plan.palette[role] : undefined;
    if (ink === undefined) throw new Error("unknown_palette_role");
    return ink;
  };
  for (const layer of plan.layers) {
    if (
      !closed(layer, "id subject bounds ink z opacity locked mask edge depth shape") ||
      !id.test(layer.id) ||
      !id.test(layer.subject) ||
      layers.has(layer.id) ||
      order.has(layer.z) ||
      !integer(layer.z, 0, 1024) ||
      !bounded(layer.opacity, 0.01, 1) ||
      !bounded(layer.depth, -1, 1) ||
      typeof layer.locked !== "boolean" ||
      !goodBox(layer.bounds) ||
      (layer.mask !== null && (!goodBox(layer.mask) || !overlap(layer.bounds, layer.mask))) ||
      !["crisp", "clipped"].includes(layer.edge) ||
      (layer.edge === "clipped") !== (layer.mask !== null)
    )
      throw new Error("invalid_layer");
    if (
      plan.clear.some(
        (area) => overlap(area, layer.bounds) && (layer.mask === null || overlap(area, layer.mask)),
      )
    )
      throw new Error("negative_space_occupied");
    paint(layer.ink);
    const shape = layer.shape;
    switch (shape.kind) {
      case "ellipse":
      case "rect":
        if (!closed(shape, "kind")) throw new Error("invalid_primitive");
        break;
      case "polygon":
        if (
          !closed(shape, "kind points") ||
          shape.points.length < 3 ||
          shape.points.length > 48 ||
          shape.points.some(([x, y]) => !bounded(x, 0, 1) || !bounded(y, 0, 1))
        )
          throw new Error("invalid_polygon");
        break;
      case "copy":
        if (!closed(shape, "kind text")) throw new Error("invalid_copy");
        glyphs(shape.text, layer.bounds, plan.width, plan.height);
        break;
      case "procedural": {
        if (!closed(shape, "kind frame program")) throw new Error("invalid_procedural_layer");
        const { program, estimate } = inspectProgram(shape.program);
        if (
          program.seed !== plan.seed ||
          !integer(shape.frame, 0, program.frames - 1) ||
          estimate.marks > 1024 ||
          program.palette.some((ink) => !colours.some(([, color]) => color === ink))
        )
          throw new Error("invalid_procedural_layer");
        break;
      }
      default:
        throw new Error("unknown_shape");
    }
    subjects.set(layer.subject, (subjects.get(layer.subject) ?? 0) + 1);
    order.add(layer.z);
    layers.set(layer.id, layer);
  }
  for (const [subject, count] of Object.entries(plan.counts)) {
    if (!id.test(subject) || !integer(count, 1, 32) || subjects.get(subject) !== count)
      throw new Error("subject_count_mismatch");
  }
  for (const relation of plan.relations) {
    const a = layers.get(relation.first)?.bounds;
    const b = layers.get(relation.second)?.bounds;
    if (
      !closed(relation, "kind first second gap") ||
      a === undefined ||
      b === undefined ||
      relation.first === relation.second ||
      !["inside", "left-of", "disjoint"].includes(relation.kind) ||
      !bounded(relation.gap, 0, 0.5)
    )
      throw new Error("invalid_relation");
    const holds =
      relation.kind === "inside"
        ? contains(a, b, relation.gap)
        : relation.kind === "left-of"
          ? a[0] + a[2] + relation.gap <= b[0]
          : !overlap(a, b, relation.gap);
    if (!holds) throw new Error("layout_constraint_unsatisfied");
  }
  return {
    digest: structuredDigest("concept-images/v1/layout", plan),
    sorted: [...layers.values()].sort((a, b) => a.z - b.z),
    paint,
  };
}

export interface Pose {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly angle: number;
  readonly opacity: number;
}
export interface Camera {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}
export interface View {
  readonly camera: Camera;
  readonly poses: ReadonlyMap<string, Pose>;
  readonly programTick?: number;
}

function transform(layer: Layer, view: View | undefined) {
  const [x, y, w, h] = layer.bounds;
  const camera = view?.camera ?? { x: 0, y: 0, zoom: 1 };
  const pose = view?.poses.get(layer.id) ?? { x: 0, y: 0, scale: 1, angle: 0, opacity: 1 };
  const cx = (x + w / 2 + pose.x - 0.5 - camera.x) * camera.zoom + 0.5;
  const cy = (y + h / 2 + pose.y - 0.5 - camera.y) * camera.zoom + 0.5;
  const scale = pose.scale * camera.zoom;
  const cosine = Math.cos((pose.angle * Math.PI) / 180);
  const sine = Math.sin((pose.angle * Math.PI) / 180);
  return { cx, cy, scale, cosine, sine, opacity: layer.opacity * pose.opacity };
}

type Paint =
  | { box: Box; colour: string; alpha: number; kind: "rect" | "ellipse" }
  | { box: Box; colour: string; alpha: number; kind: "polygon"; points: readonly Point[] };
const boxPaint = (area: GlyphBox, colour: string): Paint => ({
  box: area,
  kind: "rect",
  colour,
  alpha: 1,
});
function shapes(
  layer: Layer,
  plan: Composition,
  paint: (role: string) => string,
  programTick = 0,
): Paint[] {
  const colour = paint(layer.ink);
  const { shape: form, bounds: box } = layer;
  if (form.kind === "copy")
    return glyphs(form.text, box, plan.width, plan.height).map((area) => boxPaint(area, colour));
  if (form.kind === "procedural") {
    const { program, frame } = form;
    const sample = (frame + (layer.locked ? 0 : programTick)) % program.frames;
    return frameGeometry(program, sample).marks.map(({ x, y, radius, ink, alpha }) => ({
      kind: "ellipse",
      colour: program.palette[ink] ?? colour,
      alpha,
      box: [
        box[0] + ((x - radius) * box[2]) / program.width,
        box[1] + ((y - radius) * box[3]) / program.height,
        (2 * radius * box[2]) / program.width,
        (2 * radius * box[3]) / program.height,
      ],
    }));
  }
  if (form.kind === "polygon")
    return [{ kind: form.kind, points: form.points, box, colour, alpha: 1 }];
  return [{ kind: form.kind, box, colour, alpha: 1 }];
}

const decimal = (n: number) => Number(n.toFixed(7));
function svgShape(shape: Paint) {
  const [x, y, w, h] = shape.box.map(decimal);
  const [a, b, c, d] = shape.box;
  const style = `fill="${shape.colour}" opacity="${decimal(shape.alpha)}"`;
  if (shape.kind === "rect") return `<rect x="${x}" y="${y}" width="${w}" height="${h}" ${style}/>`;
  if (shape.kind === "polygon") {
    const points = shape.points.map(([u, v]) => `${decimal(a + u * c)},${decimal(b + v * d)}`);
    return `<path d="M${points.join(" L")} Z" ${style}/>`;
  }
  return `<ellipse cx="${decimal(a + c / 2)}" cy="${decimal(b + d / 2)}" rx="${decimal(c / 2)}" ry="${decimal(d / 2)}" ${style}/>`;
}
function layerClip(layer: Layer): Box | null {
  if (layer.shape.kind !== "procedural") return layer.mask;
  if (layer.mask === null) return layer.bounds;
  const [x, y, w, h] = layer.bounds;
  const [a, b, c, d] = layer.mask;
  const left = Math.max(x, a),
    top = Math.max(y, b);
  return [left, top, Math.min(x + w, a + c) - left, Math.min(y + h, b + d) - top];
}

export function vectorComposition(plan: Composition) {
  const checked = inspectComposition(plan);
  const defs: string[] = [];
  const compiler = [];
  const layerTree = [];
  const groups = [];
  for (const layer of checked.sorted) {
    const clip = layerClip(layer);
    let clipAttribute = "";
    if (clip !== null) {
      defs.push(
        `<clipPath id="clip-${layer.id}">${svgShape(boxPaint(clip, "#000000"))}</clipPath>`,
      );
      clipAttribute = ` clip-path="url(#clip-${layer.id})"`;
    }
    if (layer.shape.kind === "procedural") {
      const proposed = compileProject(layer.shape.program, {
        target: "svg",
        revision: TARGETS.svg,
        frame: layer.shape.frame,
      });
      if (proposed.status !== "compiled") throw new Error("compiler_layer_refused");
      compiler.push({ layer: layer.id, project: proposed });
    }
    const copy = layer.shape.kind === "copy" ? ` aria-label="${layer.shape.text}"` : "";
    groups.push(
      `<g id="layer-${layer.id}" data-subject="${layer.subject}" opacity="${layer.opacity}"${copy}${clipAttribute}>${shapes(layer, plan, checked.paint).map(svgShape).join("")}</g>`,
    );
    layerTree.push({
      id: layer.id,
      subject: layer.subject,
      z: layer.z,
      depth: layer.depth,
      locked: layer.locked,
      editable: true,
      baked: false,
    });
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${plan.width}" height="${plan.height}" viewBox="0 0 1 1" preserveAspectRatio="none"><defs>${defs.join("")}</defs><rect width="1" height="1" fill="${checked.paint(plan.background)}"/>${groups.join("")}</svg>\n`;
  return {
    svg,
    output: sha256(svg),
    layout: checked.digest,
    layerTree,
    compiler,
    colourSpace: "sRGB" as const,
    method: "code-vector" as const,
  };
}

function covers(shape: Paint, u: number, v: number) {
  if (!at(shape.box, u, v)) return false;
  const [x, y, w, h] = shape.box;
  const a = (u - x) / w,
    b = (v - y) / h;
  if (shape.kind === "rect") return true;
  if (shape.kind !== "polygon") return (2 * a - 1) ** 2 + (2 * b - 1) ** 2 <= 1;
  let inside = false;
  for (const [index, p] of shape.points.entries()) {
    const prev = shape.points.at(index - 1);
    if (prev === undefined) continue;
    if (p[1] > b !== prev[1] > b && a < ((prev[0] - p[0]) * (b - p[1])) / (prev[1] - p[1]) + p[0])
      inside = !inside;
  }
  return inside;
}
function channels(ink: string) {
  return [1, 3, 5].map((at) => Number.parseInt(ink.slice(at, at + 2), 16));
}

/** The trusted reference consumes data and produces pixels without running generated source. */
export function rasterComposition(plan: Composition, view?: View) {
  return raster(plan, view);
}

function raster(
  plan: Composition,
  view?: View,
  paintCoverage?: (pixel: number, layer: Layer) => void,
) {
  const checked = inspectComposition(plan);
  const programTick = view?.programTick ?? 0;
  if (!integer(programTick, 0, 10000)) throw new Error("invalid_program_tick");
  const { width, height } = plan;
  const rgba = new Uint8Array(width * height * 4);
  const background = [...channels(checked.paint(plan.background)), 255];
  for (let i = 0; i < rgba.length; i += 4) rgba.set(background, i);
  let work = 0;
  for (const layer of checked.sorted) {
    const t = transform(layer, view);
    if (
      ![t.cx, t.cy, t.scale, t.cosine, t.sine, t.opacity].every(Number.isFinite) ||
      t.scale <= 0 ||
      !bounded(t.opacity, 0, 1) ||
      t.scale > 16
    )
      throw new Error("invalid_render_pose");
    if (t.opacity === 0) continue;
    const [lx, ly, lw, lh] = layer.bounds;
    const centerX = lx + lw / 2,
      centerY = ly + lh / 2;
    const clip = layerClip(layer);
    if (view !== undefined && plan.clear.length > 0) {
      const extents = clip ?? layer.bounds;
      const [x, y, w, h] = extents;
      const dx = x + w / 2 - centerX,
        dy = y + h / 2 - centerY;
      const cx = t.cx + t.scale * (dx * t.cosine - dy * t.sine);
      const cy = t.cy + t.scale * (dx * t.sine + dy * t.cosine);
      const hw = (t.scale * (Math.abs(t.cosine) * w + Math.abs(t.sine) * h)) / 2;
      const hh = (t.scale * (Math.abs(t.sine) * w + Math.abs(t.cosine) * h)) / 2;
      if (plan.clear.some((area) => overlap(area, [cx - hw, cy - hh, 2 * hw, 2 * hh])))
        throw new Error("animated_negative_space_occupied");
    }
    for (const shape of shapes(layer, plan, checked.paint, programTick)) {
      const [x, y, w, h] = shape.box;
      const corners = [
        [x, y],
        [x + w, y],
        [x, y + h],
        [x + w, y + h],
      ].map(([u = 0, v = 0]) => [
        t.cx + t.scale * ((u - centerX) * t.cosine - (v - centerY) * t.sine),
        t.cy + t.scale * ((u - centerX) * t.sine + (v - centerY) * t.cosine),
      ]);
      const left = Math.max(0, Math.floor(Math.min(...corners.map(([u = 0]) => u)) * width));
      const top = Math.max(0, Math.floor(Math.min(...corners.map(([, v = 0]) => v)) * height));
      const right = Math.min(width, Math.ceil(Math.max(...corners.map(([u = 0]) => u)) * width));
      const bottom = Math.min(
        height,
        Math.ceil(Math.max(...corners.map(([, v = 0]) => v)) * height),
      );
      work += Math.max(0, right - left) * Math.max(0, bottom - top);
      if (work > 16_000_000) throw new Error("composition_work_limit");
      const rgb = channels(shape.colour);
      const alpha = shape.alpha * t.opacity;
      for (let row = top; row < bottom; row++)
        for (let col = left; col < right; col++) {
          const dx = ((col + 0.5) / width - t.cx) / t.scale,
            dy = ((row + 0.5) / height - t.cy) / t.scale;
          const u = centerX + t.cosine * dx + t.sine * dy,
            v = centerY - t.sine * dx + t.cosine * dy;
          if ((clip === null || at(clip, u, v)) && covers(shape, u, v)) {
            const index = row * width + col;
            const pixel = index * 4;
            if (alpha > 0) paintCoverage?.(index, layer);
            for (const [channel, value] of rgb.entries())
              rgba[pixel + channel] = Math.round(
                (rgba[pixel + channel] ?? 0) * (1 - alpha) + value * alpha,
              );
          }
        }
    }
  }
  return {
    width,
    height,
    rgba,
    layout: checked.digest,
    method: "code-raster" as const,
    colourSpace: "sRGB" as const,
  };
}

export interface ConditionSelection {
  readonly method: "direct-image" | "image-to-video";
  readonly guide: "mask" | "depth" | "edge" | null;
  readonly layer: string | null;
  readonly rights: string;
}

/** Produce only the admitted local conditioning artifacts. The caller retains the editable layout. */
export function compositionConditioning(
  input: Composition,
  selection: ConditionSelection,
  approve: (selection: ConditionSelection, layout: string, brief: string) => boolean,
) {
  const plan = structuredClone(input);
  const { width, height, approvedBrief } = plan;
  const layout = inspectComposition(plan).digest;
  const { method, guide, layer, rights } = selection;
  if (
    !closed(selection, "method guide layer rights") ||
    !["direct-image", "image-to-video"].includes(method) ||
    ![null, "mask", "depth", "edge"].includes(guide) ||
    !/^sha256:[a-f0-9]{64}$/u.test(rights) ||
    width > 1024 ||
    height > 1024 ||
    (method === "image-to-video" && guide !== null) ||
    (guide === "mask" && !plan.layers.some((item) => item.id === layer && !item.locked)) ||
    (guide !== "mask" && layer !== null) ||
    !approve(selection, layout, approvedBrief)
  )
    throw new Error("conditioning_denied");

  const coverage = new Uint16Array(width * height);
  const protectedPixels = guide === "mask" ? new Uint8Array(coverage.length) : null;
  const { rgba } = raster(plan, undefined, (index, item) => {
    if (guide === "mask") {
      if (item.id === layer) coverage[index] = 255;
      if (item.locked && protectedPixels !== null) protectedPixels[index] = 1;
    } else if (guide === "depth") {
      coverage[index] = 1 + Math.round((item.depth + 1) * 127);
    } else if (guide === "edge") {
      coverage[index] = item.z + 1;
    }
  });
  const source = guide === "depth" || guide === "edge" ? null : new Uint8Array(coverage.length * 3);
  const control = guide === null ? null : new Uint8Array(coverage.length);
  for (let i = 0; i < coverage.length; i++) {
    source?.set(rgba.subarray(i * 4, i * 4 + 3), i * 3);
    if (control === null) continue;
    const at = coverage[i] ?? 0;
    if (guide === "edge") {
      control[i] =
        (i % width > 0 && coverage[i - 1] !== at) ||
        (i % width < width - 1 && coverage[i + 1] !== at) ||
        (i >= width && coverage[i - width] !== at) ||
        (i + width < coverage.length && coverage[i + width] !== at)
          ? 255
          : 0;
    } else {
      control[i] = protectedPixels?.[i] ? 0 : at;
    }
  }
  if (guide === "mask" && !control?.includes(255)) throw new Error("empty_conditioning_mask");
  return {
    layout,
    approvedBrief,
    method,
    editableSource: plan,
    source:
      source === null
        ? null
        : {
            bytes: source,
            descriptor: {
              role: "image",
              artifact: sha256(source),
              width,
              height,
              rights,
              format: "rgb8",
            },
          },
    guide:
      control === null
        ? null
        : {
            bytes: control,
            descriptor: {
              role: guide,
              artifact: sha256(control),
              width,
              height,
              rights,
              format: "gray8",
            },
          },
  };
}

export function exportRaster(plan: Composition) {
  const pixels = rasterComposition(plan);
  const png = encodePng(pixels);
  return { ...pixels, png, output: sha256(png), editableSource: plan, baked: true };
}

export function repaint(
  plan: Composition,
  base: string,
  id: string,
  change: Pick<Layer, "ink" | "bounds">,
) {
  if (inspectComposition(plan).digest !== base) throw new Error("stale_composition");
  const original = plan.layers.find((layer) => layer.id === id);
  if (!original || original.locked) throw new Error("layer_protected");
  if (
    plan.layers.some(
      (layer) =>
        layer.locked &&
        (overlap(layer.bounds, original.bounds) || overlap(layer.bounds, change.bounds)),
    )
  ) {
    throw new Error("repaint_touches_protected_area");
  }
  const layout = {
    ...plan,
    layers: plan.layers.map((layer) =>
      layer.id === id ? { ...layer, ink: change.ink, bounds: change.bounds } : layer,
    ),
  };
  const { digest } = inspectComposition(layout);
  return {
    layout,
    digest,
    inverse: { base: digest, id, change: { ink: original.ink, bounds: original.bounds } },
  };
}
