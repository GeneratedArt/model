import { STUDIES, studyProgram } from "../../../labs/creative-coding/src/studies.ts";
import type { VisualNode, VisualProgram } from "../../../packages/visual-program/src/program.ts";

export function study(id: string) {
  const descriptor = STUDIES.find((entry) => entry.id === id);
  if (!descriptor) throw new Error("unknown_fixture");
  return studyProgram(descriptor);
}

const source = { ...study("gesture-thread"), width: 120, height: 72, controls: [] };
const node = (
  id: string,
  op: VisualNode["op"],
  inputs: string[],
  args: number[],
  stream: string | null = null,
): VisualNode => ({ id, op, inputs, args, stream });
function graph(nodes: VisualNode[], output: string): VisualProgram {
  return { ...source, nodes: [...nodes, node("output", "output", [output], [])], output: "output" };
}

export const PORT_FIXTURES = {
  "curve-endpoints": graph([node("wave", "stroke", [], [7, 0.6, 2])], "wave"),
  "seeded-islands": study("seeded-islands"),
  "alpha-overlay": graph(
    [
      node("core", "centre", [], [5]),
      node("top", "material", ["core"], [1, 0.35, 1]),
      node("dust", "scatter", [], [12, 0.5, 2], "dust-stream"),
      node("ink", "material", ["dust"], [0, 0.6, 1]),
      node("layers", "blend", ["ink", "top"], []),
    ],
    "layers",
  ),
  "rain-currents": study("rain-currents"),
  "gesture-thread": study("gesture-thread"),
  "moving-frame": graph(
    [
      node("wave", "stroke", [], [9, 0.3, 3]),
      node("turn", "transform", ["wave"], [4, -3, 0.75, 35]),
      node("drift", "animate", ["turn"], [7, 0.75, 10]),
    ],
    "drift",
  ),
};

export const REPLAY = [
  { frame: 0, pointer: { x: 0.5, y: 0.5 } },
  { frame: 17, pointer: { x: 0.27, y: 0.73 } },
  { frame: 47, pointer: { x: 0, y: 0.35 } },
];
