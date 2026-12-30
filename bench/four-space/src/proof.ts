import { multiply, orthographic, toPixel, view, type Vec3 } from "../../three/src/transform.ts";
import { dot } from "../../procedural-3d/src/vector.ts";
import { projectEdges, rotated, section, tesseract, type Vec4 } from "./space.ts";

const fmt = (n: number) => Number(n.toFixed(3));
export function spatialCamera(eye: Vec3 = [2.6, 1.9, 3.8], span = 1.6) {
  const projection = multiply(
    orthographic(-span, span, span, -span, 0.1, 50),
    view(eye, [0, 0, 0], eye[0] === 0 && eye[2] === 0 ? [0, 0, -1] : [0, 1, 0]),
  );
  return (p: Vec3) => toPixel(projection, p, 192, 192);
}
export function sliceAtlas(
  frames: readonly number[],
  options: {
    readonly normal: Vec4;
    readonly reducedMotion: boolean;
    readonly transparent: boolean;
  },
) {
  if (
    frames.length < 1 ||
    frames.length > 12 ||
    frames.some((n) => !Number.isInteger(n) || n < 0 || n >= 96)
  )
    throw new Error("atlas_frame_budget");
  const eye: Vec3 = [2.6, 1.9, 3.8];
  const camera = spatialCamera(eye),
    scale = options.transparent ? 0.34 : 0.94;
  const tiles = frames.map((time, i) => {
    const phase = options.reducedMotion ? 0 : (time / 96) * Math.PI * 2;
    const form = rotated(tesseract(), [
      { plane: "xy", radians: phase },
      { plane: "zw", radians: phase * 2 },
    ]);
    const preview = projectEdges(form, { kind: "perspective", eye: 2.1, near: 0.4 });
    const slice = section(form, options.normal, 0.7 * Math.sin(phase));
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
