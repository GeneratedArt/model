import { readFileSync } from "node:fs";
import type { BrowserLab, LabPage } from "@generatedart/bench-browser";
import { adapterClass, GL_CENSUS_SCRIPT, probeWebGpu } from "@generatedart/bench-browser";
import type { WebGpuSupport } from "@generatedart/bench-browser";
import { compare } from "./reference.ts";
import type { Difference } from "./reference.ts";
import type { Job } from "./shaders.ts";
import { estimatedBytes, isFixtureSource } from "./shaders.ts";
import { gpuTime, summarize } from "./timing.ts";
import type { FrameTimes, GpuTime, Unavailable } from "./timing.ts";

/** How a job ended when it did not produce a picture. Each has its own cause and remedy. */
export type Stopped = {
  outcome:
    | "unsupported"
    | "compile_error"
    | "link_error"
    | "uniform_error"
    | "texture_error"
    | "gl_error"
    | "context_lost"
    | "over_budget";
  detail: string | null;
};
export type JobResult =
  Stopped | { outcome: "ran"; detail: null; values: number[]; gpuNanoseconds?: number | null };

export type Judgement =
  (Difference & { outcome: "match" | "numeric_drift" | "non_finite"; tolerance: number }) | Stopped;

/** Compare a finished job with reference values. An unfinished job keeps its own outcome. */
export function judge(
  result: JobResult,
  expected: ArrayLike<number>,
  tolerance: number,
): Judgement {
  if (result.outcome !== "ran") return result;
  const difference = compare(result.values, expected, tolerance);
  const outcome =
    difference.nonFinite > 0
      ? ("non_finite" as const)
      : difference.beyond > 0
        ? ("numeric_drift" as const)
        : ("match" as const);
  return { outcome, tolerance, ...difference };
}

export interface Capabilities {
  adapter: string | null;
  adapterClass: "hardware" | "software" | "unknown";
  extensions: string[];
  fragmentFloat: Record<
    "low" | "medium" | "high",
    { mantissaBits: number; minExponent: number; maxExponent: number }
  >;
  limits: Record<string, number>;
}

export interface Performance {
  outcome: "ran" | "over_budget";
  detail: string | null;
  elapsedMs: number;
  frameTime: FrameTimes | Unavailable;
  gpuTime: GpuTime | Unavailable;
  memory: { status: "estimated"; bytes: number };
}

export interface LossReport {
  events: string[];
  before: JobResult;
  during?: JobResult;
  after: JobResult;
}

function admit(job: Job, api: "webgl" | "webgpu"): Stopped | null {
  if (!isFixtureSource(job, api))
    return { outcome: "unsupported", detail: "shader outside fixture catalog" };
  if (![job.width, job.height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 8192))
    return { outcome: "unsupported", detail: "texture size outside fixture limits" };
  const textures = Object.entries(job.textures ?? {});
  if (textures.length > 8) return { outcome: "over_budget", detail: "fixture texture count" };
  for (const [name, image] of textures) {
    if (
      ![image.width, image.height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 256) ||
      !["srgb", "linear"].includes(image.space) ||
      image.data.length !== image.width * image.height * 4 ||
      !image.data.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    )
      return { outcome: "texture_error", detail: `${name} has invalid texture data` };
  }
  for (const [name, uniform] of Object.entries(job.uniforms)) {
    const values = [uniform.value].flat();
    if (values.length !== (uniform.type === "vec2" ? 2 : 1) || !values.every(Number.isFinite))
      return { outcome: "uniform_error", detail: `${name} has invalid uniform data` };
  }
  if (estimatedBytes(job) > 16 * 1024 * 1024)
    return { outcome: "over_budget", detail: "fixture allocation budget" };
  return null;
}

const page = (file: string) =>
  readFileSync(new URL(`../fixtures/page/${file}`, import.meta.url), "utf8");

export class ShaderLab {
  readonly #page: LabPage;
  #closePromise: Promise<void> | undefined;
  private constructor(opened: LabPage) {
    this.#page = opened;
  }

  static async open(lab: BrowserLab): Promise<ShaderLab> {
    return new ShaderLab(
      await lab.open({
        files: new Map([["index.html", new TextEncoder().encode("<!doctype html><body></body>")]]),
        width: 64,
        height: 64,
        clock: "real",
        headScript: `${GL_CENSUS_SCRIPT}\naddEventListener("DOMContentLoaded", () => {${page("webgl.js")}\n${page("webgpu.js")}});`,
      }),
    );
  }

  close(): Promise<void> {
    return (this.#closePromise ??= this.#page.close());
  }

  /** Every call has a deadline, because a stuck driver would otherwise wait for ever. */
  async #call<T>(script: string, deadlineMs = 20_000): Promise<T | Stopped> {
    if (this.#closePromise) return { outcome: "context_lost", detail: "fixture page closed" };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Stopped>((done) => {
      timer = setTimeout(() => {
        done({ outcome: "over_budget", detail: "stopped from outside" });
        void this.close().catch(() => undefined);
      }, deadlineMs);
    });
    const work = this.#page.page.evaluate<T>(script);
    // If the deadline wins, closing the page makes this fail later. That is expected.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async capabilities(): Promise<Capabilities | null> {
    const seen = await this.#page.page.evaluate<Omit<Capabilities, "adapterClass"> | null>(
      "webglBench.capabilities()",
    );
    return seen && { ...seen, adapterClass: adapterClass(seen.adapter) };
  }

  runWebGl(job: Job): Promise<JobResult> {
    const refused = admit(job, "webgl");
    if (refused) return Promise.resolve(refused);
    return this.#call<JobResult>(`webglBench.run(${JSON.stringify(job)})`);
  }

  runWebGpu(job: Job): Promise<JobResult> {
    if (job.wgsl === null) {
      return Promise.resolve({ outcome: "unsupported", detail: "no WGSL version" });
    }
    const refused = admit(job, "webgpu");
    if (refused) return Promise.resolve(refused);
    return this.#call<JobResult>(`webgpuBench.run(${JSON.stringify(job)})`);
  }

  async time(
    job: Job,
    { frames = 60, warmup = 10, budgetMs = 5_000 } = {},
  ): Promise<Performance | Stopped> {
    const refused = admit(job, "webgl");
    if (refused) return refused;
    type Timed = {
      outcome: "ran" | "over_budget";
      detail: string | null;
      samples: number[];
      elapsedMs: number;
      gpu: { nanoseconds: number } | { reason: string };
    };
    const seen = await this.#call<Timed>(
      `webglBench.time(${JSON.stringify(job)}, ${JSON.stringify({ frames, warmup, budgetMs })})`,
      budgetMs * 2 + 5_000,
    );
    if (!("samples" in seen)) return seen;
    return {
      outcome: seen.outcome,
      detail: seen.detail,
      elapsedMs: seen.elapsedMs,
      frameTime: summarize(seen.samples),
      gpuTime:
        "reason" in seen.gpu
          ? { status: "unavailable", reason: seen.gpu.reason }
          : gpuTime(seen.gpu.nanoseconds),
      memory: { status: "estimated", bytes: estimatedBytes(job) },
    };
  }

  lose(job: Job, api: "webgl" | "webgpu"): Promise<LossReport | Stopped> {
    const refused = admit(job, api);
    if (refused) return Promise.resolve(refused);
    return this.#call<LossReport>(`${api}Bench.lose(${JSON.stringify(job)})`);
  }

  /** Live WebGL objects of each kind. */
  census(): Promise<Record<string, number>> {
    return this.#page.page.evaluate("__gl()");
  }
}

export type Backend = "webgpu" | "webgl2" | "cpu-reference";
export interface CapabilityRow {
  configuration: string;
  webgl2: Capabilities | { outcome: "unsupported"; reason: string };
  webgpu: WebGpuSupport;
  /** What a viewer with this configuration would get, best first. The last always works. */
  fallback: Backend[];
}

export async function capabilityRow(
  lab: BrowserLab,
  configuration: string,
): Promise<CapabilityRow> {
  const shaders = await ShaderLab.open(lab);
  try {
    const webgl2 = await shaders.capabilities();
    const webgpu = await probeWebGpu(lab);
    const canRender = webgl2?.extensions.includes("EXT_color_buffer_float") ?? false;
    return {
      configuration,
      webgl2: webgl2 ?? { outcome: "unsupported", reason: "webgl2_unavailable" },
      webgpu,
      fallback: [
        ...(webgpu.outcome === "available" ? (["webgpu"] as const) : []),
        ...(canRender ? (["webgl2"] as const) : []),
        "cpu-reference",
      ],
    };
  } finally {
    await shaders.close();
  }
}

/** What a set of results was measured on, and what that leaves out. */
export function measuredOn(matrix: readonly Pick<CapabilityRow, "webgl2">[]) {
  const seen = matrix.flatMap(({ webgl2 }) => ("adapterClass" in webgl2 ? [webgl2] : []));
  const classes = new Set(seen.map((c) => c.adapterClass));
  const adapterClass = classes.size === 1 ? ([...classes][0] ?? "unknown") : "unknown";
  const notes = {
    software: "Software rendering. These are not GPU measurements.",
    hardware: "Hardware rendering, on the adapter named in the matrix.",
    unknown: "The adapter is not known, or differs. Do not read these as GPU measurements.",
  };
  return {
    adapterClass,
    note: notes[adapterClass],
    notRun: [
      ...(classes.has("hardware")
        ? []
        : [
            {
              configuration: "hardware GPU",
              outcome: "blocked",
              reason: "no_hardware_adapter_here",
            },
          ]),
      { configuration: "Firefox", outcome: "blocked", reason: "browser_not_installed" },
      { configuration: "WebKit", outcome: "blocked", reason: "browser_not_installed" },
    ],
  };
}
