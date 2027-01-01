import type { Target } from "../../../knowledge/creative/src/index.ts";

export const INPUTS = ["seed", "field", "rules", "points", "shape", "motion"] as const;
export type Input = (typeof INPUTS)[number];
export const FEATURES = [
  "flow",
  "warp",
  "diffusion",
  "branching",
  "fractal",
  "cells",
  "mesh",
  "distance",
  "spacing",
  "agents",
  "physical-motion",
  "optical-motion",
  "four-dimensional-section",
  "animated-volume",
  "opacity",
] as const;
export type Feature = (typeof FEATURES)[number];
export type Scalar = {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly initial: number;
};

export interface Profile {
  readonly id: string;
  readonly cue: Feature;
  readonly targets: readonly Target[];
  readonly inputs: readonly Input[];
  readonly work: number;
  readonly precision: "f32" | "f64";
  readonly control: Scalar;
  readonly repair: string;
  readonly fallback: string;
}

export const PROFILES: readonly Profile[] = [
  {
    id: "source-over",
    cue: "opacity",
    targets: ["canvas"],
    inputs: [],
    work: 80,
    precision: "f32",
    control: { name: "opacity", min: 0, max: 1, initial: 0.5 },
    repair:
      "Compare a single partially transparent patch over a checked background and inspect the alpha channel.",
    fallback: "Verify source and background layers independently.",
  },
  {
    id: "gradient-noise",
    cue: "warp",
    targets: ["svg", "canvas"],
    inputs: ["seed"],
    work: 160,
    precision: "f32",
    control: { name: "coordinateAmplitude", min: 0, max: 0.25, initial: 0.08 },
    repair: "Reduce the displacement before sampling and compare against an undeformed grid.",
    fallback: "Use a bounded analytic coordinate displacement.",
  },
  {
    id: "gray-scott",
    cue: "diffusion",
    targets: ["canvas"],
    inputs: ["seed", "field"],
    work: 240,
    precision: "f32",
    control: { name: "timeStep", min: 0.05, max: 0.5, initial: 0.2 },
    repair: "Reduce the time step and check both concentration fields for finite values.",
    fallback: "Use an authored static two-field threshold.",
  },
  {
    id: "d0l-rewriting",
    cue: "branching",
    targets: ["svg", "canvas"],
    inputs: ["rules"],
    work: 230,
    precision: "f32",
    control: { name: "rewrites", min: 0, max: 6, initial: 3 },
    repair: "Check bracket balance and cap expansions before drawing the branches.",
    fallback: "Render one rewriting pass.",
  },
  {
    id: "koch-turtle",
    cue: "fractal",
    targets: ["svg", "canvas"],
    inputs: ["seed"],
    work: 270,
    precision: "f64",
    control: { name: "depth", min: 0, max: 5, initial: 3 },
    repair: "Lower subdivision depth and test the perimeter against a known iteration.",
    fallback: "Draw the previous iteration.",
  },
  {
    id: "cellular-noise",
    cue: "cells",
    targets: ["svg", "canvas"],
    inputs: ["points"],
    work: 140,
    precision: "f32",
    control: { name: "sampleStep", min: 1, max: 16, initial: 4 },
    repair: "Inspect nearest-site ties and use consistent sample coordinates.",
    fallback: "Draw sites alone when sampled boundaries are too coarse.",
  },
  {
    id: "delaunay-triangulation",
    cue: "mesh",
    targets: ["svg", "canvas"],
    inputs: ["points"],
    work: 180,
    precision: "f64",
    control: { name: "siteCap", min: 3, max: 128, initial: 32 },
    repair: "Deduplicate sites and test collinearity before triangulating.",
    fallback: "Use a polyline for collinear coordinates.",
  },
  {
    id: "signed-distance-box",
    cue: "distance",
    targets: ["svg", "canvas"],
    inputs: ["shape"],
    work: 100,
    precision: "f32",
    control: { name: "offset", min: -0.15, max: 0.15, initial: 0.02 },
    repair: "Test known interior and exterior points before plotting the zero contour.",
    fallback: "Render the undeformed box outline.",
  },
  {
    id: "poisson-disc",
    cue: "spacing",
    targets: ["svg", "canvas"],
    inputs: ["seed"],
    work: 130,
    precision: "f64",
    control: { name: "minimumGap", min: 0.012, max: 0.2, initial: 0.055 },
    repair: "Compare all pairs at a small size and reduce requested density if placement stalls.",
    fallback: "Use a deterministic sparse grid.",
  },
  {
    id: "flocking",
    cue: "agents",
    targets: ["canvas"],
    inputs: ["motion"],
    work: 320,
    precision: "f64",
    control: { name: "neighborRadius", min: 0.03, max: 0.2, initial: 0.09 },
    repair: "Use a fixed simulation step and bound velocity before updating positions.",
    fallback: "Use authored independent trajectories.",
  },
  {
    id: "frame-indexed-replay",
    cue: "physical-motion",
    targets: ["canvas", "svg"],
    inputs: ["motion"],
    work: 80,
    precision: "f64",
    control: { name: "frameStep", min: 1, max: 8, initial: 1 },
    repair: "Sample by frame index instead of wall-clock delivery time.",
    fallback: "Show one fixed frame.",
  },
];

export const ALIASES: Readonly<Record<Feature, readonly string[]>> = {
  opacity: ["mixed opacity", "alpha compositing", "opacité", "opacidad", "透明度"],
  flow: ["streamlines", "vector field", "campo vectorial", "champ vectoriel", "流线"],
  warp: [
    "domain warp",
    "warped grid",
    "displace sampling coordinates",
    "deformar coordenadas",
    "déformer la grille",
    "扭曲网格",
  ],
  diffusion: [
    "reaction diffusion",
    "growing spots",
    "concentration fields",
    "reacción difusión",
    "réaction diffusion",
    "反应扩散",
  ],
  branching: [
    "l-system",
    "rewrite symbols",
    "branching twigs",
    "reescribir símbolos",
    "réécrire les symboles",
    "改写规则",
  ],
  fractal: [
    "self-similar",
    "recursive coastline",
    "nested triangles",
    "autosimilar",
    "autosimilaire",
    "自相似",
  ],
  cells: [
    "nearest site",
    "voronoi",
    "territory borders",
    "punto más cercano",
    "site le plus proche",
    "最近点",
  ],
  mesh: [
    "triangular mesh",
    "delaunay",
    "triangular neighbours",
    "malla triangular",
    "maillage triangulaire",
    "三角网格",
  ],
  distance: [
    "signed distance",
    "offset contour",
    "inside and outside",
    "distancia con signo",
    "distance signée",
    "有符号距离",
  ],
  spacing: [
    "minimum gap",
    "non-overlapping dots",
    "poisson-disc",
    "puntos separados",
    "écart minimum",
    "最小间距",
  ],
  agents: ["boids", "moving swarm", "flocking", "enjambre", "essaim", "群集"],
  "physical-motion": [
    "actual displacement",
    "physical motion",
    "kinetic sculpture",
    "moving elements",
    "movimiento físico",
    "déplacement réel",
    "实际位移",
  ],
  "optical-motion": [
    "optical illusion",
    "static optical",
    "apparent motion",
    "ilusión óptica",
    "illusion optique",
    "视错觉",
  ],
  "four-dimensional-section": [
    "4d slice",
    "four-dimensional section",
    "tesseract section",
    "sección de cuatro dimensiones",
    "coupe en quatre dimensions",
    "四维切片",
  ],
  "animated-volume": [
    "rotating 3d",
    "animated volume",
    "3d animation",
    "volumen animado",
    "volume animé",
    "三维动画",
  ],
};
