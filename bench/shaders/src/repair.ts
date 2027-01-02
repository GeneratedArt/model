import { createHash } from "node:crypto";
import { judge, type JobResult } from "./lab.ts";
import { DEFAULTS, DROPPED_OCTAVE, GRADIENT_TYPO, shaderJob, type Job } from "./shaders.ts";
import { REFERENCE, draw, toleranceFor } from "./reference.ts";

const FIXTURES = {
  "glsl-compile-typo": {
    api: "webgl",
    name: "gradient",
    reference: "gradient",
    outcome: "compile_error",
    edit: GRADIENT_TYPO,
  },
  "wgsl-compile-typo": {
    api: "webgpu",
    name: "gradient",
    reference: "gradient",
    outcome: "compile_error",
    edit: { find: "uv.x * uv.y", replace: "uw.y" },
  },
  "glsl-dropped-octave": {
    api: "webgl",
    name: "fbm-fast",
    reference: "fbm",
    outcome: "numeric_drift",
    edit: DROPPED_OCTAVE,
  },
} as const;

export type RepairCase = keyof typeof FIXTURES;
type Run = (job: Job) => Promise<JobResult>;
const digest = (source: string) => createHash("sha256").update(source).digest("hex");

/** Driver logs stay descriptive. Only an in-range location can authorize the built-in edit. */
export function compilerLines(api: "webgl" | "webgpu", detail: string | null, lineCount: number) {
  if (!detail || detail.length > 4096) return [];
  const pattern = api === "webgl" ? /^ERROR:\s*0:(\d+):/gimu : /^(\d+):\d+\s/gmu;
  return [
    ...new Set(
      [...detail.matchAll(pattern)]
        .map((match) => Number(match[1]))
        .filter((line) => Number.isSafeInteger(line) && line > 0 && line <= lineCount),
    ),
  ];
}

/** A fixture repair succeeds only after the failed and restored sources are run against the same oracle. */
export async function repairShaderFixture(
  lab: { runWebGl: Run; runWebGpu: Run },
  name: RepairCase,
) {
  if (!Object.hasOwn(FIXTURES, name)) throw new Error("unknown_shader_repair_fixture");
  const spec = FIXTURES[name];
  const repaired = shaderJob(spec.name);
  const original = spec.api === "webgl" ? repaired.fragment : repaired.wgsl;
  if (original === null || original.split(spec.edit.find).length !== 2)
    throw new Error("shader_repair_source_changed");
  const at = original.indexOf(spec.edit.find);
  const faultySource = original.replace(spec.edit.find, spec.edit.replace);
  const faulty =
    spec.api === "webgl"
      ? { ...repaired, fragment: faultySource }
      : { ...repaired, wgsl: faultySource };
  const expected = draw(REFERENCE[spec.reference], DEFAULTS);
  const tolerance = toleranceFor(spec.reference, DEFAULTS);
  const run = (job: Job) => (spec.api === "webgl" ? lab.runWebGl(job) : lab.runWebGpu(job));
  const before = judge(await run(faulty), expected, tolerance);
  const patch = {
    file: `${spec.name}.${spec.api === "webgl" ? "frag" : "wgsl"}`,
    line: original.slice(0, at).split("\n").length,
    from: spec.edit.replace,
    to: spec.edit.find,
    beforeSha256: digest(faultySource),
    afterSha256: digest(original),
  };
  if (before.outcome !== spec.outcome)
    return { status: "fault_not_reproduced" as const, before, patch, after: null };
  const lines =
    before.outcome === "compile_error"
      ? compilerLines(spec.api, before.detail, faultySource.split("\n").length)
      : [];
  if (before.outcome === "compile_error" && !lines.includes(patch.line))
    return { status: "diagnostic_outside_patch" as const, before, patch, lines, after: null };
  const after = judge(await run(repaired), expected, tolerance);
  return {
    status: after.outcome === "match" ? ("verified" as const) : ("repair_failed" as const),
    before,
    patch,
    lines,
    after,
  };
}
