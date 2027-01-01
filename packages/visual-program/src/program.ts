import { canonicalize, isPlainObject, structuredDigest } from "../../contracts/src/index.ts";

export type Unit = "count" | "px" | "ratio" | "deg" | "index" | "step";
export type Binding = number | { readonly control: string };

export interface Control {
  readonly name: string;
  readonly unit: Unit;
  readonly minimum: number;
  readonly maximum: number;
  readonly value: number;
  readonly locked: boolean;
}

type Arg = readonly [unit: Unit, min: number, max: number];
interface OpSpec {
  readonly args: readonly Arg[];
  readonly inputs: readonly [min: number, max: number];
  readonly random: boolean;
}

const generator = (args: readonly Arg[], random = false): OpSpec => ({
  args,
  inputs: [0, 0],
  random,
});
const unary = (...args: readonly Arg[]): OpSpec => ({ args, inputs: [1, 1], random: false });

/** Arguments are ordered. Their named units and bounded domains are part of v1. */
export const OPERATORS = {
  lattice: generator(
    [
      ["px", 4, 96],
      ["ratio", 0, 1],
      ["px", 1, 12],
    ],
    true,
  ),
  grammar: generator([
    ["count", 1, 7],
    ["deg", 5, 85],
    ["px", 2, 100],
  ]),
  recurse: generator([
    ["count", 1, 5],
    ["ratio", 0.1, 0.75],
    ["px", 3, 80],
  ]),
  scatter: generator(
    [
      ["count", 1, 240],
      ["ratio", 0.05, 1],
      ["px", 1, 12],
    ],
    true,
  ),
  flow: generator(
    [
      ["count", 1, 32],
      ["count", 2, 32],
      ["px", 0.5, 10],
    ],
    true,
  ),
  packing: generator(
    [
      ["count", 1, 72],
      ["px", 1, 12],
      ["px", 0, 6],
    ],
    true,
  ),
  cells: generator(
    [
      ["count", 4, 36],
      ["ratio", 0.05, 0.85],
      ["step", 1, 32],
    ],
    true,
  ),
  attractor: generator(
    [
      ["count", 8, 1024],
      ["ratio", 0.2, 2.5],
      ["ratio", 0.15, 1],
    ],
    true,
  ),
  distance: generator([
    ["px", 2, 24],
    ["px", 3, 96],
    ["px", 0.25, 16],
  ]),
  centre: generator([["px", 1, 16]]),
  stroke: generator([
    ["count", 2, 96],
    ["ratio", 0.1, 1],
    ["px", 1, 12],
  ]),
  warp: unary(["px", 0, 48], ["ratio", 0.1, 4], ["deg", -180, 180]),
  transform: unary(["px", -256, 256], ["px", -256, 256], ["ratio", 0.1, 3], ["deg", -180, 180]),
  animate: unary(["px", 0, 64], ["ratio", 0.1, 4], ["deg", -180, 180]),
  pointer: unary(["ratio", 0, 1], ["px", -64, 64], ["px", -64, 64]),
  material: unary(["index", 0, 7], ["ratio", 0.02, 1], ["ratio", 0.1, 2]),
  mask: unary(["px", -256, 256], ["px", -256, 256], ["px", 1, 256]),
  feedback: unary(["count", 1, 5], ["px", 1, 16], ["ratio", 0.1, 0.9]),
  blend: { args: [], inputs: [2, 4], random: false } satisfies OpSpec,
  output: unary(),
} as const;

export type Operator = keyof typeof OPERATORS;
export interface VisualNode {
  readonly id: string;
  readonly op: Operator;
  readonly inputs: readonly string[];
  readonly args: readonly Binding[];
  readonly stream: string | null;
}

export interface VisualProgram {
  readonly version: 1;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
  readonly fps: number;
  readonly seed: number;
  readonly background: string;
  readonly palette: readonly string[];
  readonly controls: readonly Control[];
  readonly nodes: readonly VisualNode[];
  readonly output: string;
}

export interface Estimate {
  readonly marks: number;
  readonly work: number;
  readonly workingBytes: number;
}
const UNIT: readonly unknown[] = ["count", "px", "ratio", "deg", "index", "step"];
const WHOLE: readonly Unit[] = ["count", "index", "step"];
const number = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0);
const whole = (value: unknown, min: number, max: number): value is number =>
  number(value) && Number.isSafeInteger(value) && value >= min && value <= max;
const id = (value: unknown): value is string =>
  typeof value === "string" && value.match(/^[a-z][a-z0-9-]{0,47}$/u)?.[0] === value;
const colour = (value: unknown) =>
  typeof value === "string" && value.length === 7 && /^#[a-f0-9]{6}$/u.test(value);

function closed(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== names.length) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return names.every((name) => {
    const property = Object.getOwnPropertyDescriptor(value, name);
    return property?.enumerable === true && Object.hasOwn(property, "value");
  });
}

function denseList(value: unknown, min: number, max: number): value is readonly unknown[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length < min ||
    value.length > max ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false;
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return false;
  }
  return true;
}

function fail(code: string): never {
  throw new Error(code);
}

function parseControl(value: unknown): Control {
  if (
    !closed(value, ["name", "unit", "minimum", "maximum", "value", "locked"]) ||
    !id(value["name"]) ||
    !UNIT.includes(value["unit"]) ||
    typeof value["locked"] !== "boolean"
  ) {
    return fail("invalid_control");
  }
  const { minimum, maximum, value: current, unit } = value;
  if (
    !number(minimum) ||
    !number(maximum) ||
    !number(current) ||
    minimum > current ||
    current > maximum ||
    (WHOLE.includes(unit as Unit) && ![minimum, maximum, current].every(Number.isSafeInteger))
  ) {
    return fail("invalid_control_range");
  }
  return value as unknown as Control;
}

function readBound(binding: unknown, arg: Arg, controls: ReadonlyMap<string, Control>) {
  const [unit, min, max] = arg;
  if (number(binding)) {
    if (
      binding < min ||
      binding > max ||
      (WHOLE.includes(unit) && !Number.isSafeInteger(binding))
    ) {
      return fail("argument_out_of_bounds");
    }
    return { lower: binding, upper: binding };
  }
  if (!closed(binding, ["control"]) || !id(binding["control"])) return fail("invalid_binding");
  const control = controls.get(binding["control"]);
  if (!control || control.unit !== unit) return fail("incompatible_control_unit");
  if (control.minimum < min || control.maximum > max) return fail("argument_out_of_bounds");
  return { lower: control.minimum, upper: control.maximum };
}

function costs(
  program: Pick<VisualProgram, "width" | "height">,
  op: Operator,
  inputs: readonly number[],
  lo: readonly number[],
  hi: readonly number[],
) {
  const a = hi[0] ?? 0;
  const b = hi[1] ?? 0;
  const first = inputs[0] ?? 0;
  const cells = (spacing: number) =>
    Math.ceil(program.width / spacing) * Math.ceil(program.height / spacing);
  switch (op) {
    case "lattice":
      return { marks: cells(lo[0] ?? 4), factor: 1 };
    case "distance":
      return { marks: cells(lo[0] ?? 2), factor: 1 };
    case "grammar":
      return { marks: 2 ** (a + 1), factor: 1 };
    case "recurse":
      return { marks: (3 ** (a + 1) - 1) / 2, factor: 1 };
    case "scatter":
    case "attractor":
    case "stroke":
      return { marks: a, factor: 1 };
    case "centre":
      return { marks: 1, factor: 1 };
    case "flow":
      return { marks: a * b, factor: 1 };
    case "packing":
      return { marks: a, factor: a * 12 };
    case "cells":
      return { marks: a * a, factor: hi[2] ?? 1 };
    case "feedback":
      return { marks: first * (a + 1), factor: 1 };
    case "blend":
      return { marks: inputs.reduce((total, count) => total + count, 0), factor: 1 };
    default:
      return { marks: first, factor: 1 };
  }
}

export function inspectProgram(value: unknown): { program: VisualProgram; estimate: Estimate } {
  if (
    !closed(value, [
      "version",
      "width",
      "height",
      "frames",
      "fps",
      "seed",
      "background",
      "palette",
      "controls",
      "nodes",
      "output",
    ]) ||
    value["version"] !== 1 ||
    !whole(value["width"], 8, 512) ||
    !whole(value["height"], 8, 512) ||
    !whole(value["frames"], 1, 1200) ||
    !whole(value["fps"], 1, 120) ||
    !whole(value["seed"], 0, 0xffffffff) ||
    !colour(value["background"]) ||
    !denseList(value["palette"], 1, 8) ||
    !value["palette"].every(colour) ||
    !denseList(value["nodes"], 1, 64) ||
    !denseList(value["controls"], 0, 48) ||
    !id(value["output"])
  ) {
    return fail("invalid_program");
  }
  const size = { width: value["width"], height: value["height"] };
  const controls = new Map<string, Control>();
  for (const raw of value["controls"]) {
    const control = parseControl(raw);
    if (controls.has(control.name)) return fail("duplicate_control");
    controls.set(control.name, control);
  }
  const known = new Map<string, { node: VisualNode; marks: number }>();
  const streams = new Set<string>();
  const usedControls = new Set<string>();
  let work = 0;
  let workingBytes = size.width * size.height * 4;
  for (const raw of value["nodes"]) {
    if (
      !closed(raw, ["id", "op", "inputs", "args", "stream"]) ||
      !id(raw["id"]) ||
      known.has(raw["id"]) ||
      typeof raw["op"] !== "string" ||
      !Object.hasOwn(OPERATORS, raw["op"])
    )
      return fail("invalid_node");
    const op = raw["op"] as Operator;
    const spec = OPERATORS[op];
    const [min, max] = spec.inputs;
    const refs = raw["inputs"];
    const args = raw["args"];
    if (
      !denseList(refs, min, max) ||
      !denseList(args, spec.args.length, spec.args.length) ||
      new Set(refs).size !== refs.length
    )
      return fail("wrong_arity");
    const dependencies = refs.map((ref) => {
      const prior = id(ref) ? known.get(ref) : undefined;
      if (!prior || prior.node.op === "output") return fail("forward_or_missing_input");
      return prior.marks;
    });
    if (spec.random) {
      if (!id(raw["stream"]) || streams.has(raw["stream"])) return fail("invalid_random_stream");
      streams.add(raw["stream"]);
    } else if (raw["stream"] !== null) return fail("unexpected_random_stream");
    const bounds = spec.args.map((arg, index) => {
      const binding = args[index];
      const result = readBound(binding, arg, controls);
      if (isPlainObject(binding) && typeof binding["control"] === "string")
        usedControls.add(binding["control"]);
      return result;
    });
    if (op === "material" && (bounds[0]?.upper ?? -1) >= value["palette"].length)
      return fail("palette_index_out_of_bounds");
    const { marks, factor } = costs(
      size,
      op,
      dependencies,
      bounds.map(({ lower }) => lower),
      bounds.map(({ upper }) => upper),
    );
    work += marks * factor;
    workingBytes += marks * 64;
    if (marks > 8192 || work > 160_000 || workingBytes > 4_000_000)
      return fail("program_budget_exceeded");
    known.set(raw["id"], { node: raw as unknown as VisualNode, marks });
  }
  const terminal = known.get(value["output"]);
  if (terminal?.node.op !== "output") return fail("invalid_output");
  const reached = new Set<string>();
  const pending = [terminal.node.id];
  for (const next of pending) {
    if (reached.has(next)) continue;
    reached.add(next);
    pending.push(...(known.get(next)?.node.inputs ?? []));
  }
  if (reached.size !== known.size || usedControls.size !== controls.size)
    return fail("unused_graph_data");
  return {
    program: value as unknown as VisualProgram,
    estimate: { marks: terminal.marks, work, workingBytes },
  };
}

export const programDigest = (program: VisualProgram) =>
  structuredDigest("visual-program/v1", inspectProgram(program).program);

/** UTF-8 interchange form for editable graph data. Whitespace and key order carry no meaning. */
export function serializeProgram(program: VisualProgram) {
  return `${canonicalize(inspectProgram(program).program)}\n`;
}

export function parseProgram(text: string) {
  if (text.length > 128_000) throw new Error("program_document_too_large");
  return inspectProgram(JSON.parse(text) as unknown).program;
}
