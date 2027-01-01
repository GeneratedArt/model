import { sha256 } from "../../../packages/contracts/src/index.ts";
import { planPipeline, type Operator, type Pass, type Pipeline, type Resource } from "./graph.ts";

export type Fixture = "displaced" | "instances" | "blur" | "feedback" | "particles" | "reduction";
export const FIXTURES = [
  "displaced",
  "instances",
  "blur",
  "feedback",
  "particles",
  "reduction",
] as const;
export type Fault =
  | "wrong-border"
  | "wrong-stride"
  | "stale-feedback"
  | "missing-displacement"
  | "missing-instance"
  | "lost-tail";
const drawStages: Record<Operator, Pass["stage"]> = {
  displace: "vertex",
  instance: "vertex",
  "blur-x": "fragment",
  "blur-y": "fragment",
  feedback: "fragment",
  "particle-update": "compute",
  reduce: "compute",
};
export function fixture(name: Fixture, width = 11, height = 7): Pipeline {
  if (!FIXTURES.includes(name)) throw new Error("unknown_pipeline_fixture");
  const r = (id: string, external = false, w = width, h = height): Resource => ({
    id,
    width: w,
    height: h,
    samples: 1,
    format: "r32uint",
    external,
  });
  const pass = (
    operator: Operator,
    reads: readonly string[],
    writes: string,
    after: readonly string[] = [],
  ): Pass => ({
    id: operator,
    operator,
    reads,
    writes,
    after,
    stage: drawStages[operator],
    workgroup:
      operator === "reduce" ? [8, 1, 1] : operator === "particle-update" ? [8, 4, 1] : null,
  });
  const primary = r("source", true),
    output = r("result");
  let resources = [primary, output],
    passes: Pass[];
  switch (name) {
    case "blur":
      resources = [primary, r("horizontal"), output];
      passes = [
        pass("blur-x", ["source"], "horizontal"),
        pass("blur-y", ["horizontal"], "result", ["blur-x"]),
      ];
      break;
    case "feedback":
      resources = [primary, r("history", true), r("next"), output];
      passes = [
        pass("feedback", ["source", "history"], "next"),
        { ...pass("feedback", ["source", "next"], "result", ["feedback"]), id: "feedback-repeat" },
      ];
      break;
    case "reduction":
      resources = [primary, r("result", false, 1, 1)];
      passes = [pass("reduce", ["source"], "result")];
      break;
    case "displaced":
      passes = [pass("displace", ["source"], "result")];
      break;
    case "particles":
      passes = [pass("particle-update", ["source"], "result")];
      break;
    case "instances":
      passes = [pass("instance", ["source"], "result")];
      break;
  }
  return { version: 1, resources, passes, output: "result" };
}

export function originalInputs(width: number, height: number, seed: number) {
  if (
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 256 ||
    height > 256
  )
    throw new Error("fixture_input_limit");
  return {
    source: Uint32Array.from(
      { length: width * height },
      (_, i) => (i * 31 + Math.floor(i / width) * 7 + seed) % 251,
    ),
    history: Uint32Array.from({ length: width * height }, (_, i) => (i * 19 + seed * 3) % 239),
  };
}
export type PassReadback = { readonly id: string; readonly values: Uint32Array };
export function reference(p: Pipeline, seed: number, fault?: Fault): PassReadback[] {
  planPipeline(p);
  const root = p.resources.find(({ id }) => id === "source");
  if (root === undefined) throw new Error("missing_fixture_source");
  const { width: w, height: h } = root,
    n = w * h;
  const supplied = originalInputs(w, h, seed);
  const values = new Map<string, Uint32Array>(Object.entries(supplied));
  const read = (a: Uint32Array, x: number, y: number) => {
    if (fault === "wrong-border" && (x < 0 || x >= w || y < 0 || y >= h)) return 0;
    return a[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))] ?? 0;
  };
  return p.passes.map((pass) => {
    const a = values.get(pass.reads[0] ?? ""),
      b = values.get(pass.reads[1] ?? "");
    if (a === undefined) throw new Error("missing_fixture_input");
    let out: Uint32Array;
    if (pass.operator === "reduce") {
      const count = fault === "lost-tail" ? Math.floor(n / 8) * 8 : n;
      let sum = 0;
      for (let i = 0; i < count; i++) sum += a[i] ?? 0;
      out = Uint32Array.of(sum);
    } else {
      out = new Uint32Array(n);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x,
            value = a[i] ?? 0;
          switch (pass.operator) {
            case "blur-x":
              out[i] = Math.floor((read(a, x - 1, y) + 2 * value + read(a, x + 1, y)) / 4);
              break;
            case "blur-y":
              out[i] = Math.floor((read(a, x, y - 1) + 2 * value + read(a, x, y + 1)) / 4);
              break;
            case "feedback": {
              const prior = fault === "stale-feedback" ? supplied.history : b;
              out[i] = Math.floor((value + 3 * (prior?.[i] ?? 0)) / 4);
              break;
            }
            case "particle-update":
              out[i] = (value + 13 + ((fault === "wrong-stride" ? y * h + x : i) % 17)) % 255;
              break;
            case "displace":
              out[i] =
                fault === "missing-displacement" ? value : (value + ((x * x + 3 * y) % 31)) % 255;
              break;
            case "instance":
              out[i] =
                fault === "missing-instance" && x % 3 === 0
                  ? 0
                  : (value + Math.floor(x / 3) * 17) % 255;
              break;
          }
        }
    }
    values.set(pass.writes, out);
    return { id: pass.id, values: out };
  });
}
export function firstDivergence(
  expected: readonly PassReadback[],
  actual: readonly PassReadback[],
) {
  for (const [index, e] of expected.entries()) {
    const output = actual[index];
    if (output === undefined || output.id !== e.id || output.values.length !== e.values.length)
      return { pass: e.id, index: null, kind: "pass_or_extent" };
    for (const [i, wanted] of e.values.entries())
      if (output.values[i] !== wanted)
        return {
          pass: e.id,
          index: i,
          kind: "pixel_or_value",
          expected: wanted,
          actual: output.values[i],
        };
  }
  return expected.length === actual.length
    ? null
    : { pass: null, index: null, kind: "extra_output" };
}

/** Freeze integer output bytes in little-endian order and refuse lossy host coercion. */
export function comparePassReadback(
  expected: readonly PassReadback[],
  raw: readonly { readonly id: string; readonly values: readonly number[] }[],
) {
  if (raw.length !== expected.length)
    return { status: "refused" as const, reason: "readback_pass_count" };
  const actual: PassReadback[] = [];
  const passes = [];
  for (const [i, pass] of expected.entries()) {
    const seen = raw[i];
    if (!seen || seen.id !== pass.id || seen.values.length !== pass.values.length)
      return { status: "refused" as const, reason: "readback_pass_layout", pass: pass.id };
    const packed = Buffer.alloc(seen.values.length * 4);
    let maximumDelta = 0;
    let different = 0;
    for (const [index, word] of seen.values.entries()) {
      if (!Number.isSafeInteger(word) || word < 0 || word > 0xffffffff)
        return { status: "refused" as const, reason: "readback_invalid_word", pass: pass.id };
      packed.writeUInt32LE(word, index * 4);
      const delta = Math.abs(word - (pass.values[index] ?? NaN));
      if (delta > 0) different++;
      maximumDelta = Math.max(maximumDelta, delta);
    }
    actual.push({ id: pass.id, values: Uint32Array.from(seen.values) });
    passes.push({
      id: pass.id,
      digest: sha256(packed),
      maximumDelta,
      different,
      samples: seen.values.length,
    });
  }
  const divergence = firstDivergence(expected, actual);
  return { status: "compared" as const, passes, divergence };
}
