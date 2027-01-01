import { multiply, orthographic, toPixel, view, type Vec3 } from "../../three/src/transform.ts";
import { dot } from "../../procedural-3d/src/vector.ts";
import {
  projectEdges,
  rotated,
  section,
  simplex,
  tesseract,
  type Plane,
  type Vec4,
} from "./space.ts";

const fmt = (n: number) => Number(n.toFixed(3));
export function spatialCamera(eye: Vec3 = [2.6, 1.9, 3.8], span = 1.6) {
  if (
    !eye.every(Number.isFinite) ||
    Math.hypot(...eye) < 0.1 ||
    Math.hypot(...eye) > 40 ||
    !Number.isFinite(span) ||
    span < 0.1 ||
    span > 40
  )
    throw new Error("invalid_spatial_proof_camera");
  const projection = multiply(
    orthographic(-span, span, span, -span, 0.1, 50),
    view(eye, [0, 0, 0], eye[0] === 0 && eye[2] === 0 ? [0, 0, -1] : [0, 1, 0]),
  );
  return (p: Vec3) => toPixel(projection, p, 192, 192);
}
interface RotationTrack {
  readonly plane: Plane;
  readonly offset: number;
  readonly revolutions: number;
}
const defaultTracks: readonly RotationTrack[] = [
  { plane: "xy", offset: 0, revolutions: 1 },
  { plane: "zw", offset: 0, revolutions: 2 },
];

export function sliceAtlas(
  frames: readonly number[],
  options: {
    readonly normal: Vec4;
    readonly reducedMotion: boolean;
    readonly transparent: boolean;
    readonly shape?: "tesseract" | "simplex";
    readonly projection?: Parameters<typeof projectEdges>[1];
    readonly tracks?: readonly RotationTrack[];
    readonly offset?: number;
    readonly sweep?: number;
    readonly eye?: Vec3;
    readonly span?: number;
  },
) {
  if (
    frames.length < 1 ||
    frames.length > 12 ||
    frames.some((n) => !Number.isInteger(n) || n < 0 || n >= 96)
  )
    throw new Error("atlas_frame_budget");
  const {
    tracks = defaultTracks,
    offset = 0,
    sweep = 0.7,
    eye = [2.6, 1.9, 3.8],
    span = 1.6,
    projection = { kind: "perspective", eye: 2.1, near: 0.4 },
    shape = "tesseract",
  } = options;
  if (
    !["tesseract", "simplex"].includes(shape) ||
    !["orthographic", "perspective"].includes(projection.kind) ||
    !Number.isFinite(offset) ||
    Math.abs(offset) > 3 ||
    !Number.isFinite(sweep) ||
    Math.abs(sweep) > 3 ||
    tracks.length > 12 ||
    tracks.some((track) => !Number.isInteger(track.revolutions) || Math.abs(track.revolutions) > 8)
  )
    throw new Error("invalid_atlas_controls");
  const source = shape === "simplex" ? simplex() : tesseract();
  const camera = spatialCamera(eye, span),
    scale = options.transparent ? 0.34 : 0.94;
  const tiles = frames.map((time, i) => {
    const phase = options.reducedMotion ? 0 : (time / 96) * Math.PI * 2;
    const form = rotated(
      source,
      tracks.map(({ plane, offset, revolutions }) => ({
        plane,
        radians: offset + phase * revolutions,
      })),
    );
    const preview = projectEdges(form, projection);
    const slice = section(form, options.normal, offset + sweep * Math.sin(phase));
    const screen = (p: Vec3) => {
      const hit = camera(p);
      return hit ? [fmt(hit.x), fmt(hit.y)].join(",") : null;
    };
    const poly = preview.map(({ a, b, depth }) => {
      const start = screen(a),
        end = screen(b);
      return start && end
        ? `<path d="M${start}L${end}" stroke="${depth > 0 ? "#35b9ae" : "#7d92ac"}" fill="none"/>`
        : "";
    });
    const map = new Map(slice.vertices.map((item) => [item.id, item.p]));
    const pieces = [...slice.faces]
      .sort((a, b) => {
        const depth = (ids: readonly string[]) =>
          ids.reduce((sum, id) => sum + dot(map.get(id) ?? [0, 0, 0], eye), 0) / ids.length;
        return depth(a.vertices) - depth(b.vertices);
      })
      .map(({ vertices, id }) => {
        const contour = vertices.map((id) => {
          const p = map.get(id);
          return p ? screen(p) : null;
        });
        return contour.every((p) => p !== null)
          ? `<polygon id="tile-${i}-${id}" points="${contour.join(" ")}" fill="#ffb979" fill-opacity="${scale}" stroke="#ffdaaf"/>`
          : "";
      });
    return `<g transform="translate(0 ${i * 192})">${poly.join("")}<g transform="translate(192 0)">${pieces.join("")}</g></g>`;
  });
  return {
    frames: [...frames],
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="${frames.length * 192}" viewBox="0 0 384 ${frames.length * 192}"><rect width="100%" height="100%" fill="#14202d"/>${tiles.join("")}</svg>\n`,
    losses: ["animated-section-topology-requires-per-frame-meshes"],
  };
}

/** One 96-tick edit loop sampled on a fixed clock, with a static accessibility fallback. */
export function sliceLoop(options: Parameters<typeof sliceAtlas>[1]) {
  if (options.reducedMotion) return sliceAtlas([0], options).svg;
  const frames = Array.from({ length: 12 }, (_, frame) => frame * 8);
  const atlas = sliceAtlas(frames, options).svg;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="192" viewBox="0 0 384 192"><title>Four-space section loop</title><style>.reel{animation:dimensional-reel 4s steps(12,end) infinite}@keyframes dimensional-reel{to{transform:translateY(-2304px)}}@media(prefers-reduced-motion:reduce){.reel{animation:none}}</style><g class="reel">${atlas}</g></svg>\n`;
}
