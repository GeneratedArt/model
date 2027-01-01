import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";

export type Format = "r32uint" | "rgba8unorm" | "vec2f";
export type Operator =
  "displace" | "instance" | "blur-x" | "blur-y" | "feedback" | "particle-update" | "reduce";
export interface Resource {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly format: Format;
  readonly samples: 1 | 4;
  readonly external: boolean;
}
export interface Pass {
  readonly id: string;
  readonly operator: Operator;
  readonly stage: "vertex" | "fragment" | "compute";
  readonly reads: readonly string[];
  readonly writes: string;
  readonly after: readonly string[];
  readonly workgroup: readonly [number, number, number] | null;
}
export interface Pipeline {
  readonly version: 1;
  readonly resources: readonly Resource[];
  readonly passes: readonly Pass[];
  readonly output: string;
}
export const LIMITS = { bytes: 8 * 1024 * 1024, axis: 256, invocations: 128, workgroupAxis: 64 };
const ID = /^[a-z][a-z0-9-]{0,47}$/u;
const integer = (n: number, min: number, max: number) =>
  Number.isInteger(n) && n >= min && n <= max;
const array = (value: unknown): boolean => Array.isArray(value);
const closed = (value: unknown, keys: readonly string[]) =>
  isPlainObject(value) &&
  Reflect.ownKeys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"));
const stage: Record<Operator, Pass["stage"]> = {
  displace: "vertex",
  instance: "vertex",
  "blur-x": "fragment",
  "blur-y": "fragment",
  feedback: "fragment",
  "particle-update": "compute",
  reduce: "compute",
};

export function planPipeline(p: Pipeline, maximum = LIMITS.bytes) {
  if (
    !closed(p, ["version", "resources", "passes", "output"]) ||
    !array(p.resources) ||
    !array(p.passes) ||
    (p.version as unknown) !== 1 ||
    p.resources.length < 2 ||
    p.resources.length > 24 ||
    p.passes.length < 1 ||
    p.passes.length > 16 ||
    !Number.isSafeInteger(maximum) ||
    maximum < 1 ||
    maximum > LIMITS.bytes
  )
    throw new Error("pipeline_shape_or_budget");
  const resources = new Map<string, Resource>();
  for (const r of p.resources) {
    if (
      !closed(r, ["id", "width", "height", "format", "samples", "external"]) ||
      typeof (r.id as unknown) !== "string" ||
      !ID.test(r.id) ||
      resources.has(r.id) ||
      !integer(r.width, 1, LIMITS.axis) ||
      !integer(r.height, 1, LIMITS.axis) ||
      !["r32uint", "rgba8unorm", "vec2f"].includes(r.format) ||
      ![1, 4].includes(r.samples) ||
      typeof r.external !== "boolean"
    )
      throw new Error("invalid_render_resource");
    resources.set(r.id, r);
  }
  const spans = new Map<string, { first: number; last: number; bytes: number }>();
  const byID = new Map<string, Pass>();
  const producer = new Map<string, string>();
  const dispatch = new Map<string, readonly [number, number, number]>();
  function consume(id: string, index: number) {
    const r = resources.get(id);
    if (r === undefined) throw new Error("missing_binding");
    const prior = spans.get(id);
    if (prior === undefined)
      spans.set(id, {
        first: r.external ? 0 : index,
        last: index,
        bytes: r.width * r.height * (r.format === "vec2f" ? 8 : 4) * r.samples,
      });
    else prior.last = index;
    return r;
  }
  for (const [index, pass] of p.passes.entries()) {
    if (
      !closed(pass, ["id", "operator", "stage", "reads", "writes", "after", "workgroup"]) ||
      !array(pass.reads) ||
      !array(pass.after) ||
      pass.after.length > p.passes.length ||
      typeof (pass.id as unknown) !== "string" ||
      !ID.test(pass.id) ||
      byID.has(pass.id) ||
      !Object.hasOwn(stage, pass.operator) ||
      stage[pass.operator] !== pass.stage ||
      pass.after.some((id) => !byID.has(id)) ||
      new Set(pass.after).size !== pass.after.length
    )
      throw new Error("wrong_pass_stage_or_order");
    if (pass.reads.includes(pass.writes)) throw new Error("read_write_alias");
    if (
      pass.reads.length !== (pass.operator === "feedback" ? 2 : 1) ||
      new Set(pass.reads).size !== pass.reads.length
    )
      throw new Error("binding_count");
    const output = consume(pass.writes, index);
    if (output.external || producer.has(output.id)) throw new Error("multiple_writers");
    const inputs = pass.reads.map((name) => {
      const r = consume(name, index),
        prev = producer.get(name);
      if (!r.external && (prev === undefined || !pass.after.includes(prev)))
        throw new Error("missing_dependency");
      return r;
    });
    const first = inputs[0];
    if (
      !first ||
      [...inputs, output].some((r) => r.format !== "r32uint" || r.samples !== 1) ||
      (pass.operator === "reduce"
        ? output.width !== 1 || output.height !== 1
        : inputs.some(({ width, height }) => width !== output.width || height !== output.height))
    )
      throw new Error("incompatible_pass_layout");
    if (pass.stage === "compute") {
      const g = pass.workgroup;
      if (
        g === null ||
        !array(g) ||
        (g.length as number) !== 3 ||
        !g.every((n) => integer(n, 1, LIMITS.workgroupAxis)) ||
        g[0] * g[1] * g[2] > LIMITS.invocations ||
        g[2] !== 1 ||
        (pass.operator === "reduce" &&
          (g[0] !== 8 || g[1] !== 1 || first.width * first.height > 256))
      )
        throw new Error("workgroup_limit");
      dispatch.set(
        pass.id,
        pass.operator === "reduce"
          ? [1, 1, 1]
          : [Math.ceil(output.width / g[0]), Math.ceil(output.height / g[1]), 1],
      );
    } else if (pass.workgroup !== null) throw new Error("unexpected_workgroup");
    byID.set(pass.id, pass);
    producer.set(output.id, pass.id);
  }
  if (!producer.has(p.output) || spans.size !== resources.size)
    throw new Error("missing_pipeline_output");
  consume(p.output, p.passes.length);
  const bytes = Math.max(
    ...p.passes.map((_, i) =>
      [...spans.values()].reduce((sum, s) => sum + (s.first <= i && i <= s.last ? s.bytes : 0), 0),
    ),
  );
  if (bytes > maximum) throw new Error("gpu_memory_budget");
  return { digest: structuredDigest("gpu-pipelines/v1/graph", p), bytes, spans, dispatch };
}

export interface Lifecycle {
  readonly generation: number;
  readonly type: "create" | "release" | "lost" | "restore" | "dispose";
  readonly ref?: string;
}
export function checkResources(log: readonly Lifecycle[]) {
  if (log.length > 8192) throw new Error("resource_log_budget");
  let generation = 1,
    lost = false,
    disposed = false,
    peak = 0;
  const live = new Set<string>();
  const faults: string[] = [];
  for (const e of log) {
    if (disposed || e.generation !== generation) {
      faults.push("stale_generation");
      continue;
    }
    const validRef = e.ref !== undefined && ID.test(e.ref);
    if (e.type === "create" && !lost && validRef && !live.has(e.ref)) live.add(e.ref);
    else if (e.type === "release" && !lost && validRef && live.delete(e.ref)) {
      /* released */
    } else if (e.type === "lost" && !lost) {
      live.clear();
      lost = true;
    } else if (e.type === "restore" && lost) {
      generation++;
      lost = false;
    } else if (e.type === "dispose" && live.size === 0) disposed = true;
    else faults.push("resource_transition");
    peak = Math.max(peak, live.size);
  }
  if (!disposed || live.size > 0) faults.push("leak_or_missing_dispose");
  return { faults, peak, generation };
}

export function locateDiagnostic(
  log: string,
  spans: readonly {
    readonly first: number;
    readonly last: number;
    readonly pass: string;
    readonly stage: Pass["stage"];
  }[],
) {
  if (log.length > 4096) throw new Error("compiler_log_budget");
  const n = /\b(?:ERROR:\s*\d+:|line\s+|lineNum:\s*)(\d+)\b/iu.exec(log)?.[1];
  const line = n === undefined ? null : Number(n);
  const location =
    line === null ? null : (spans.find(({ first, last }) => line >= first && line <= last) ?? null);
  const lower = log.toLowerCase();
  const repair = lower.includes("workgroup")
    ? "match-dispatch-and-device-limit"
    : lower.includes("binding")
      ? "match-group-binding-and-layout"
      : lower.includes("sampler")
        ? "match-texture-and-filtering"
        : lower.includes("alpha")
          ? "check-premultiplication"
          : lower.includes("border")
            ? "check-clamp-at-image-edge"
            : "inspect-stage-source";
  return { line, location, repair };
}
