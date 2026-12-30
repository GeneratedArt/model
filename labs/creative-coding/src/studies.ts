import {
  type Binding,
  type Control,
  type Operator,
  type Unit,
  type VisualNode,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";

type Controls = readonly (readonly [string, Unit, number, number, number])[];
type Step = readonly [op: Operator, args: readonly Binding[]];
const param = (control: string) => ({ control });
interface Study {
  readonly id: string;
  readonly intention: string;
  readonly trace: string;
  readonly controls: Controls;
  readonly steps: readonly Step[];
  readonly fault: string;
  readonly alternative?: string;
}

export const STUDIES: readonly Study[] = [
  {
    id: "breathing-tiles",
    intention: "Make a quiet grid with a grain that swells across neighbors.",
    trace: "Grid centres → seeded smooth noise → slight turn → translucent marks.",
    controls: [
      ["spacing", "px", 10, 22, 14],
      ["grain", "ratio", 0.1, 0.9, 0.5],
      ["radius", "px", 2, 6, 3],
    ],
    steps: [
      ["lattice", [param("spacing"), param("grain"), param("radius")]],
      ["transform", [2, -1, 1, 8]],
      ["material", [0, 0.85, 1]],
    ],
    fault:
      "Reject zero spacing. Adjacent grain should vary continuously rather than reuse a constant swatch.",
    alternative: "seeded-islands",
  },
  {
    id: "ink-grammar",
    intention: "Open a branching gesture from one stem.",
    trace: "Stem → asymmetric two-way productions → turn toward the page centre → ink.",
    controls: [
      ["depth", "count", 2, 6, 4],
      ["fork", "deg", 12, 72, 32],
      ["reach", "px", 12, 29, 21],
    ],
    steps: [
      ["grammar", [param("depth"), param("fork"), param("reach")]],
      ["transform", [1, 2, 1, -8]],
      ["material", [1, 0.8, 1]],
    ],
    fault: "Reject unbounded depth and check the number of branch marks.",
    alternative: "nested-blooms",
  },
  {
    id: "nested-blooms",
    intention: "Repeat a three-fold form at successively smaller scales.",
    trace: "Centre → three rotated recursive offsets → compact composition → ink.",
    controls: [
      ["depth", "count", 1, 4, 3],
      ["contraction", "ratio", 0.22, 0.69, 0.48],
      ["radius", "px", 11, 24, 17],
    ],
    steps: [
      ["recurse", [param("depth"), param("contraction"), param("radius")]],
      ["transform", [0, 0, 0.88, 12]],
      ["material", [0, 0.72, 1]],
    ],
    fault: "Reject noncontracting recursion and verify all descendants are finite.",
  },
  {
    id: "seeded-islands",
    intention: "Place uneven islands inside a quiet ground.",
    trace: "Seeded disc samples → elliptic compression through placement → softened marks.",
    controls: [
      ["population", "count", 16, 95, 48],
      ["spread", "ratio", 0.25, 0.95, 0.65],
      ["radius", "px", 2, 6, 3],
    ],
    steps: [
      ["scatter", [param("population"), param("spread"), param("radius")]],
      ["transform", [6, -2, 0.9, 13]],
      ["material", [1, 0.8, 1]],
    ],
    fault: "Changing seed must move some islands. Changing one radius must not move any centre.",
  },
  {
    id: "rain-currents",
    intention: "Suggest rain by threading particles through a changing field.",
    trace: "Seeded tracers → bounded flow integration → small lean → opacity ramp.",
    controls: [
      ["tracers", "count", 4, 16, 9],
      ["steps", "count", 8, 24, 15],
      ["stride", "px", 1, 5, 2],
    ],
    steps: [
      ["flow", [param("tracers"), param("steps"), param("stride")]],
      ["transform", [0, 0, 0.94, 10]],
      ["material", [0, 0.95, 1]],
    ],
    fault: "Reject unbounded step count and detect a frozen field across frames.",
    alternative: "warped-ridges",
  },
  {
    id: "warped-ridges",
    intention: "Bend regular ridges without losing their spacing rhythm.",
    trace: "Regular lattice → coordinate displacement → contrast through translucent ink.",
    controls: [
      ["spacing", "px", 7, 17, 11],
      ["displacement", "px", 2, 21, 12],
      ["frequency", "ratio", 0.3, 2.7, 1.3],
    ],
    steps: [
      ["lattice", [param("spacing"), 0.14, 2.4]],
      ["warp", [param("displacement"), param("frequency"), 21]],
      ["material", [1, 0.85, 1]],
    ],
    fault: "Reject negative displacement and catch a wire that does not move marks.",
  },
  {
    id: "packed-lanterns",
    intention: "Fit distinct lights together while holding clear gaps.",
    trace: "Seeded proposals → bounded collision rejection → opaque, evenly colored circles.",
    controls: [
      ["population", "count", 8, 43, 26],
      ["radius", "px", 2, 7, 4],
      ["gap", "px", 0, 5, 2],
    ],
    steps: [
      ["packing", [param("population"), param("radius"), param("gap")]],
      ["transform", [0, 0, 1, 0]],
      ["material", [0, 0.92, 1]],
    ],
    fault: "Overlapping discs fail the separation invariant before raster inspection.",
  },
  {
    id: "cellular-garden",
    intention: "Follow a seed bed into irregular pockets of life.",
    trace: "Seeded cells → finite Conway transitions → angular layout and ink.",
    controls: [
      ["side", "count", 8, 23, 16],
      ["occupancy", "ratio", 0.25, 0.72, 0.5],
      ["generations", "step", 3, 23, 9],
    ],
    steps: [
      ["cells", [param("side"), param("occupancy"), param("generations")]],
      ["transform", [0, 0, 0.92, 6]],
      ["material", [1, 0.77, 1]],
    ],
    fault: "Clamp generations and distinguish a frozen frame from genuine transitions.",
  },
  {
    id: "strange-harbour",
    intention: "Suggest an eddy through a dense attractor trace.",
    trace: "Seeded starting point → bounded Clifford recurrence → rotate → ink.",
    controls: [
      ["samples", "count", 200, 820, 480],
      ["folding", "ratio", 0.9, 2.32, 1.7],
      ["spread", "ratio", 0.38, 0.96, 0.86],
    ],
    steps: [
      ["attractor", [param("samples"), param("folding"), param("spread")]],
      ["transform", [0, 1, 1, 18]],
      ["material", [0, 0.55, 1]],
    ],
    fault: "Require finite coordinates and a visibly changed trace when folding changes.",
  },
  {
    id: "lagoon-contours",
    intention: "Follow the boundary of joined islands and an interior void.",
    trace: "Sample signed distances → union and subtraction → threshold band → rotate and ink.",
    controls: [
      ["sample-step", "px", 2, 7, 4],
      ["radius", "px", 10, 29, 19],
      ["band", "px", 0.9, 8, 3],
    ],
    steps: [
      ["distance", [param("sample-step"), param("radius"), param("band")]],
      ["transform", [0, 0, 1, 15]],
      ["material", [1, 0.82, 1]],
    ],
    fault:
      "A threshold too narrow for the sampler can produce an empty layer. Return to the neutral band.",
  },
  {
    id: "paper-echo",
    intention: "Leave translucent echoes as a form moves away.",
    trace: "Seeded marks → paint → bounded feedback copies with finite decay.",
    controls: [
      ["echoes", "count", 1, 5, 3],
      ["offset", "px", 2, 13, 6],
      ["decay", "ratio", 0.25, 0.88, 0.63],
    ],
    steps: [
      ["scatter", [21, 0.53, 2.2]],
      ["material", [0, 0.88, 1]],
      ["feedback", [param("echoes"), param("offset"), param("decay")]],
    ],
    fault:
      "An unbounded or growing echo is invalid. The same frame must not depend on frame order.",
    alternative: "rain-currents",
  },
  {
    id: "gesture-thread",
    intention: "Move a wavy thread under the pointer while keeping its rhythm.",
    trace: "Sample a wave → explicit pointer translation → ink.",
    controls: [
      ["samples", "count", 10, 52, 30],
      ["sweep", "ratio", 0.15, 0.85, 0.45],
      ["gain", "ratio", 0.1, 0.9, 0.5],
    ],
    steps: [
      ["stroke", [param("samples"), param("sweep"), 2]],
      ["pointer", [param("gain"), 0, 0]],
      ["material", [1, 0.9, 1]],
    ],
    fault:
      "A disconnected pointer control must fail when replaying a prescribed noncentral pointer.",
  },
];

const RANDOM: ReadonlySet<Operator> = new Set([
  "lattice",
  "scatter",
  "flow",
  "packing",
  "cells",
  "attractor",
]);

export function studyProgram(study: Study, seed = 17): VisualProgram {
  const controls: Control[] = study.controls.map(([name, unit, minimum, maximum, value]) => ({
    name,
    unit,
    minimum,
    maximum,
    value,
    locked: false,
  }));
  const nodes: VisualNode[] = study.steps.map(([op, args], index) => ({
    id: `layer-${index}`,
    op,
    inputs: index === 0 ? [] : [`layer-${index - 1}`],
    args,
    stream: RANDOM.has(op) ? `source-${index}` : null,
  }));
  nodes.push({
    id: "output",
    op: "output",
    inputs: [`layer-${nodes.length - 1}`],
    args: [],
    stream: null,
  });
  return {
    version: 1,
    width: 96,
    height: 96,
    frames: 48,
    fps: 24,
    seed,
    background: "#111827",
    palette: ["#79e5ca", "#ffc889"],
    controls,
    nodes,
    output: "output",
  };
}
