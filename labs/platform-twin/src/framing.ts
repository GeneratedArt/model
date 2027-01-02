import { sha256 } from "../../../packages/contracts/src/index.ts";
import { rasterComposition, type Composition } from "../../concept-images/src/composition.ts";

/** Render a lab-only frame through the existing CPU composition engine. */
export function renderFraming(inset: boolean) {
  const plan: Composition = {
    version: 1,
    approvedBrief: sha256("Original synthetic framing oracle"),
    seed: 203,
    width: 32,
    height: 32,
    background: "ground",
    palette: { ground: "#122233", square: "#62a991" },
    excluded: [],
    clear: [],
    counts: { square: 1 },
    relations: [],
    layers: [
      {
        id: "square",
        subject: "square",
        bounds: inset ? [0.25, 0.25, 0.5, 0.5] : [0.0625, 0.0625, 0.875, 0.875],
        z: 0,
        ink: "square",
        opacity: 1,
        locked: false,
        mask: null,
        edge: "crisp",
        depth: 0,
        shape: { kind: "rect" },
      },
    ],
  };
  const { rgba, width, height } = rasterComposition(plan);
  const corner = [...rgba.slice(0, 3)];
  let left = width,
    top = height,
    right = 0,
    bottom = 0;
  for (let i = 0; i < width * height; i++) {
    if (corner.every((colour, channel) => rgba[i * 4 + channel] === colour)) continue;
    const x = i % width,
      y = Math.floor(i / width);
    left = Math.min(left, x);
    right = Math.max(right, x + 1);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y + 1);
  }
  return { bounds: [left, top, right, bottom], corner, pixels: sha256(rgba) };
}
