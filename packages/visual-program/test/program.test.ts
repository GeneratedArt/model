import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEdit, diffControls } from "../src/edit.ts";
import {
  type VisualProgram,
  inspectProgram,
  parseProgram,
  programDigest,
  serializeProgram,
} from "../src/program.ts";
import { frameGeometry } from "../src/reference.ts";

const base: VisualProgram = {
  version: 1,
  width: 96,
  height: 96,
  frames: 48,
  fps: 24,
  seed: 33,
  background: "#111827",
  palette: ["#79e5ca"],
  controls: [
    { name: "count", unit: "count", minimum: 4, maximum: 100, value: 12, locked: false },
    { name: "radius", unit: "px", minimum: 1, maximum: 12, value: 3, locked: false },
    { name: "center", unit: "px", minimum: 1, maximum: 12, value: 5, locked: true },
  ],
  nodes: [
    {
      id: "field",
      op: "scatter",
      inputs: [],
      args: [{ control: "count" }, 0.6, { control: "radius" }],
      stream: "outer",
    },
    { id: "center", op: "centre", inputs: [], args: [{ control: "center" }], stream: null },
    { id: "layers", op: "blend", inputs: ["field", "center"], args: [], stream: null },
    { id: "output", op: "output", inputs: ["layers"], args: [], stream: null },
  ],
  output: "output",
};

test("the editable interchange round-trips and validates dense data lists without reading accessors", () => {
  const serialized = serializeProgram(base);
  assert.equal(serializeProgram(parseProgram(serialized)), serialized);
  assert.equal(programDigest(parseProgram(serialized)), programDigest(base));
  const palette = [...base.palette];
  Object.defineProperty(palette, 0, { enumerable: true, get: () => assert.fail("accessor read") });
  assert.throws(() => inspectProgram({ ...base, palette }), /invalid_program/u);
  const args = Object.assign([...base.nodes[0]!.args], { annotation: "custom property" });
  assert.throws(
    () => inspectProgram({ ...base, nodes: [{ ...base.nodes[0], args }, ...base.nodes.slice(1)] }),
    /wrong_arity/u,
  );
  assert.throws(() => parseProgram(" ".repeat(128_001)), /program_document_too_large/u);
});

test("independent parameter edits commute, identify affected outputs and undo exactly", () => {
  const change = (program: VisualProgram, control: string, from: number, to: number) =>
    applyEdit(program, { base: programDigest(program), changes: [{ control, from, to }] });
  const a = change(base, "count", 12, 24);
  const b = change(base, "radius", 3, 5);
  assert.deepEqual(a.affected, ["field", "layers", "output"]);
  assert.deepEqual(
    frameGeometry(a.program, 0).layers.get("center"),
    frameGeometry(base, 0).layers.get("center"),
  );
  assert.equal(change(a.program, "radius", 3, 5).digest, change(b.program, "count", 12, 24).digest);
  assert.equal(applyEdit(a.program, a.inverse).digest, programDigest(base));
  assert.deepEqual(diffControls(base, a.program).changes, [{ control: "count", from: 12, to: 24 }]);
  assert.throws(() => change(base, "center", 5, 7), /artist_control_locked/u);
  assert.throws(
    () => applyEdit(a.program, { base: programDigest(base), changes: [] }),
    /stale_edit/u,
  );
  const parsed: unknown = JSON.parse(JSON.stringify(base));
  assert.equal(programDigest(inspectProgram(parsed).program), programDigest(base));
});

test("a two-layer mask edits the seed-driven field while the locked focal layer remains fixed", () => {
  const mask = {
    id: "field-mask",
    op: "mask",
    inputs: ["field"],
    args: [0, 0, { control: "mask-radius" }],
    stream: null,
  } as const;
  const program: VisualProgram = {
    ...base,
    controls: [
      ...base.controls,
      { name: "mask-radius", unit: "px", minimum: 8, maximum: 96, value: 32, locked: false },
    ],
    nodes: base.nodes.flatMap((node) =>
      node.id === "layers" ? [mask, { ...node, inputs: [mask.id, "center"] }] : [node],
    ),
  };
  const before = frameGeometry(program, 0);
  const edit = applyEdit(program, {
    base: programDigest(program),
    changes: [{ control: "mask-radius", from: 32, to: 8 }],
  });
  const after = frameGeometry(edit.program, 0);
  assert.deepEqual(edit.affected, ["field-mask", "layers", "output"]);
  assert.ok(after.marks.length < before.marks.length);
  for (const id of ["field", "center"])
    assert.deepEqual(after.layers.get(id), before.layers.get(id));
  assert.deepEqual(
    frameGeometry({ ...edit.program, seed: program.seed + 1 }, 0).layers.get("center"),
    before.layers.get("center"),
  );
  assert.throws(
    () => diffControls(program, { ...program, palette: ["#000000"] }),
    /structural_difference/u,
  );
  assert.equal(applyEdit(edit.program, edit.inverse).digest, programDigest(program));
});

const malformed: readonly [
  name: string,
  change: (
    raw: Record<string, unknown>,
    nodes: Record<string, unknown>[],
    controls: Record<string, unknown>[],
  ) => void,
][] = [
  [
    "future version",
    (raw) => {
      raw["version"] = 2;
    },
  ],
  [
    "infinite width",
    (raw) => {
      raw["width"] = Infinity;
    },
  ],
  [
    "huge dimensions",
    (raw) => {
      raw["height"] = 2048;
    },
  ],
  [
    "huge frame horizon",
    (raw) => {
      raw["frames"] = 5000;
    },
  ],
  [
    "invalid frame rate",
    (raw) => {
      raw["fps"] = 0;
    },
  ],
  [
    "unsigned seed overflow",
    (raw) => {
      raw["seed"] = 2 ** 32;
    },
  ],
  [
    "script palette",
    (raw) => {
      raw["palette"] = ["<script>"];
    },
  ],
  [
    "opaque command",
    (raw) => {
      raw["execute"] = "run";
    },
  ],
  [
    "unknown output",
    (raw) => {
      raw["output"] = "missing";
    },
  ],
  [
    "unexposed output",
    (raw) => {
      raw["output"] = "layers";
    },
  ],
  [
    "unknown operator",
    (_raw, nodes) => {
      nodes[0]!["op"] = "eval";
    },
  ],
  [
    "cycle",
    (_raw, nodes) => {
      nodes[2]!["inputs"] = ["layers", "center"];
    },
  ],
  [
    "forward dependency",
    (_raw, nodes) => {
      nodes[2]!["inputs"] = ["output", "center"];
    },
  ],
  [
    "duplicate edge",
    (_raw, nodes) => {
      nodes[2]!["inputs"] = ["field", "field"];
    },
  ],
  [
    "duplicate node",
    (_raw, nodes) => {
      nodes[1]!["id"] = "field";
    },
  ],
  [
    "script identity",
    (_raw, nodes) => {
      nodes[0]!["id"] = "a;alert";
    },
  ],
  [
    "wrong count unit",
    (_raw, _nodes, controls) => {
      controls[0]!["unit"] = "px";
    },
  ],
  [
    "out-of-bounds maximum",
    (_raw, _nodes, controls) => {
      controls[0]!["maximum"] = 9999;
    },
  ],
  [
    "fractional count",
    (_raw, _nodes, controls) => {
      controls[0]!["value"] = 10.1;
    },
  ],
  [
    "duplicate control",
    (_raw, _nodes, controls) => {
      controls[1]!["name"] = "count";
    },
  ],
  [
    "missing random source",
    (_raw, nodes) => {
      nodes[0]!["stream"] = null;
    },
  ],
  [
    "hidden random source",
    (_raw, nodes) => {
      nodes[1]!["stream"] = "hidden";
    },
  ],
  [
    "nonfinite binding",
    (_raw, nodes) => {
      nodes[0]!["args"] = [NaN, 0.5, 2];
    },
  ],
  [
    "deep binding",
    (_raw, nodes) => {
      nodes[0]!["args"] = [{ control: { control: "count" } }, 0.5, 2];
    },
  ],
  [
    "hidden node payload",
    (_raw, nodes) => {
      nodes[0]!["command"] = "shell";
    },
  ],
  [
    "graph budget",
    (raw, nodes, controls) => {
      raw["width"] = 512;
      raw["height"] = 512;
      nodes[0]!["op"] = "distance";
      nodes[0]!["args"] = [2, 12, 4];
      nodes[0]!["stream"] = null;
      controls.splice(0, 2);
    },
  ],
];

for (const [name, change] of malformed) {
  test(`refuses ${name}`, () => {
    const raw = structuredClone(base) as unknown as Record<string, unknown>;
    change(
      raw,
      raw["nodes"] as Record<string, unknown>[],
      raw["controls"] as Record<string, unknown>[],
    );
    assert.throws(() => inspectProgram(raw));
  });
}
