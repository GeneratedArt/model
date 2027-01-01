import { spatialCamera } from "../../four-space/src/proof.ts";
import { fibre, ribbon } from "./hopf.ts";
import type { Vec3 } from "../../procedural-3d/src/vector.ts";

export function fibreProof(
  bases: readonly Vec3[],
  progress: number,
  twist: number,
  options: {
    readonly width?: number;
    readonly phase?: number;
    readonly hue?: number;
    readonly near?: number;
    readonly pole?: "positive-w" | "negative-w";
    readonly eye?: Vec3;
  } = {},
) {
  const {
    width = 0.045,
    phase = 0,
    hue,
    near = 0.08,
    pole = "positive-w",
    eye = [2.6, 1.9, 3.8],
  } = options;
  if (
    bases.length < 1 ||
    bases.length > 8 ||
    !Number.isFinite(progress) ||
    progress < 0 ||
    progress > 1 ||
    (hue !== undefined && (!Number.isFinite(hue) || Math.abs(hue) > 360))
  )
    throw new Error("invalid_fibre_proof");
  const project = spatialCamera(eye, 3.7);
  const sphere = spatialCamera(eye, 1.2);
  const paths: string[] = [],
    marks: string[] = [];
  let prior: ReturnType<typeof fibre> | undefined;
  for (const [index, base] of bases.entries()) {
    const current = fibre(base, {
      phase,
      near,
      pole,
      error: 0.004,
      maxPoints: 1024,
      ...(prior ? { prior: prior.lift } : {}),
    });
    prior = current;
    const mark = sphere(base);
    if (mark) marks.push(`<circle cx="${mark.x}" cy="${mark.y}" r="3" fill="#ffb777"/>`);
    const samples = current.samples.map(({ projected }) => projected);
    const strip = ribbon(samples, width, current.closed, twist);
    const length = Math.floor(progress * (strip.length - 1)) + 1;
    const contour = [
      ...strip.slice(0, length).map(({ left }) => left),
      ...strip
        .slice(0, length)
        .reverse()
        .map(({ right }) => right),
    ].flatMap((point) => {
      const p = project(point);
      return p ? [`${p.x},${p.y}`] : [];
    });
    const shade = hue === undefined ? "#46bfa9" : `hsl(${(hue + index * 36 + 360) % 360} 56% 55%)`;
    paths.push(
      `<polygon id="fibre-${index}" points="${contour.join(" ")}" fill="${current.clipped ? "#dd7952" : shade}" fill-opacity=".72"/>`,
    );
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="192" viewBox="0 0 384 192"><rect width="100%" height="100%" fill="#13202b"/><circle cx="96" cy="96" r="80" fill="none" stroke="#48795f"/>${marks.join("")}<g transform="translate(192 0)">${paths.join("")}</g></svg>\n`;
}
