import { readFileSync } from "node:fs";
import type { Edge } from "./library/graph.ts";

/** Values from reference/make_vectors.py. See that file for how each is computed. */
export const vectors = JSON.parse(
  readFileSync(new URL("../fixtures/vectors.json", import.meta.url), "utf8"),
) as {
  mulberry32: { seed: number; values: number[] }[];
  gradientNoise: { seed: number; x: number; y: number; value: number }[];
  escapeTime: { cx: number; cy: number; limit: number; value: number }[];
  lifeRPentomino: number[];
  elementary: { rule: number; width: number; rows: string[] }[];
  lorenz: { t: number; state: number[] };
  normalCdf: [number, number][];
  forest: { vertices: number; edges: Edge[]; weight: number }[];
};
