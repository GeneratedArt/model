import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  compileProject,
  TARGETS,
  type Compiled,
} from "../../../packages/creative-compiler/src/compiler.ts";
import {
  inspectProgram,
  programDigest,
  type Operator,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import { frameGeometry } from "../../../packages/visual-program/src/reference.ts";
import type { Mark, Pointer } from "../../../packages/visual-program/src/kernel.mjs";

export type DesktopTarget = "processing" | "py5";
export type PortTarget = DesktopTarget | "canvas" | "p5" | "three" | "svg";
const DESKTOP = new Set<Operator>([
  "centre",
  "stroke",
  "scatter",
  "flow",
  "warp",
  "transform",
  "animate",
  "pointer",
  "material",
  "blend",
  "output",
]);

export const PORTABLE_V1 = {
  version: 1,
  basis: "top-left-x-right-y-down",
  time: "zero-based-fixed-step",
  scale: "logical-pixels-density-one",
  colour: "sRGB-unpremultiplied-alpha",
  stream: "visual-program-v1-named-imul32",
} as const;

export interface Loss {
  readonly code:
    | "unsupported_operator"
    | "static_frame_only"
    | "profile_unavailable"
    | "hand_code_requires_review";
  readonly nodes: readonly string[];
}

export function portPlan(source: VisualProgram, target: PortTarget, selectedFrame?: number) {
  const { program, estimate } = inspectProgram(source);
  const digest = programDigest(program);
  const losses: Loss[] = [];
  if (target === "processing" || target === "py5") {
    const unsupported = program.nodes.filter(({ op }) => !DESKTOP.has(op)).map(({ id }) => id);
    if (unsupported.length > 0) losses.push({ code: "unsupported_operator", nodes: unsupported });
    return {
      status: losses.length ? ("blocked" as const) : ("planned" as const),
      target,
      program,
      digest,
      estimate,
      contract: PORTABLE_V1,
      losses,
    };
  }
  const browser = compileProject(program, {
    target,
    revision: TARGETS[target],
    ...(selectedFrame === undefined ? {} : { frame: selectedFrame }),
  });
  if (browser.status === "blocked") {
    losses.push({
      code:
        browser.reason === "choose_static_svg_frame" ? "static_frame_only" : "profile_unavailable",
      nodes: [],
    });
    return {
      status: "blocked" as const,
      target,
      program,
      digest,
      estimate,
      contract: PORTABLE_V1,
      losses,
    };
  }
  if (browser.losses.includes("static_frame_only"))
    losses.push({ code: "static_frame_only", nodes: [] });
  return {
    status: "planned" as const,
    target,
    program,
    digest,
    estimate,
    contract: PORTABLE_V1,
    losses,
    browser,
  };
}

export function browserPort(
  source: VisualProgram,
  target: "canvas" | "p5" | "three" | "svg",
  frame?: number,
): Compiled {
  const planned = portPlan(source, target, frame);
  if (!("browser" in planned)) throw new Error("browser_port_unavailable");
  return planned.browser;
}

export interface Sample {
  readonly frame: number;
  readonly pointer: Pointer;
}
export interface Observation {
  readonly frame: number;
  readonly pointer: Pointer;
  readonly marks: readonly Mark[];
}
export interface Trace {
  readonly contract: 1;
  readonly graph: string;
  readonly width: number;
  readonly height: number;
  readonly pixelDensity: number;
  readonly fps: number;
  readonly palette: readonly string[];
  readonly controls: VisualProgram["controls"];
  readonly observations: readonly Observation[];
}

export function referenceTrace(input: VisualProgram, samples: readonly Sample[]): Trace {
  const { program } = inspectProgram(input);
  if (samples.length < 1 || samples.length > 8) throw new Error("invalid_trace_samples");
  return {
    contract: 1,
    graph: programDigest(program),
    width: program.width,
    height: program.height,
    pixelDensity: 1,
    fps: program.fps,
    palette: [...program.palette],
    controls: structuredClone(program.controls),
    observations: samples.map(({ frame, pointer }) => ({
      frame,
      pointer: { ...pointer },
      marks: frameGeometry(program, frame, pointer).marks,
    })),
  };
}

const MARK_FIELDS = ["x", "y", "z", "radius", "ink", "alpha"] as const;
export function compareTraces(expected: Trace, observed: Trace, tolerancePx = 0.0001) {
  if (!Number.isFinite(tolerancePx) || tolerancePx < 0 || tolerancePx > 0.01)
    throw new Error("invalid_geometry_tolerance");
  const failures = new Set<string>();
  if (
    (observed.contract as unknown) !== expected.contract ||
    observed.graph !== expected.graph ||
    observed.width !== expected.width ||
    observed.height !== expected.height
  )
    failures.add("program_or_viewport");
  if (observed.pixelDensity !== expected.pixelDensity) failures.add("backing_scale");
  if (observed.fps !== expected.fps) failures.add("frame_clock");
  if (JSON.stringify(observed.palette) !== JSON.stringify(expected.palette))
    failures.add("palette");
  if (
    structuredDigest("creative-portability/v1/controls", observed.controls) !==
    structuredDigest("creative-portability/v1/controls", expected.controls)
  )
    failures.add("controls");
  if (observed.observations.length !== expected.observations.length)
    failures.add("samples_missing");
  for (const [index, reference] of expected.observations.entries()) {
    const candidate = observed.observations[index];
    if (candidate === undefined) continue;
    if (reference.frame !== candidate.frame) failures.add("frame_origin");
    if (reference.pointer.x !== candidate.pointer.x || reference.pointer.y !== candidate.pointer.y)
      failures.add("input_mapping");
    if (reference.marks.length !== candidate.marks.length) failures.add("mark_count");
    for (const [position, referenceMark] of reference.marks.entries()) {
      const actual = candidate.marks[position];
      if (actual === undefined) continue;
      for (const field of MARK_FIELDS) {
        const tolerance = field === "alpha" ? 1e-8 : field === "ink" ? 0 : tolerancePx;
        if (
          !Number.isFinite(actual[field]) ||
          Math.abs(actual[field] - referenceMark[field]) > tolerance
        ) {
          failures.add(field === "ink" || field === "alpha" ? field : "geometry");
        }
      }
    }
  }
  return {
    status: failures.size ? ("differs" as const) : ("matches" as const),
    failures: [...failures],
    tolerancePx,
  };
}

export interface HandRegion {
  readonly id: string;
  readonly dialect: PortTarget;
  readonly base: string;
  readonly content: string;
}

/** Preserve reviewed manual bytes only at the same target and matching source region. */
export function preserveHandRegion(
  region: HandRegion,
  target: PortTarget,
  regionId: string,
  prior: string,
  next: string,
) {
  if (
    region.dialect !== target ||
    region.id !== regionId ||
    sha256(prior) !== region.base ||
    prior !== next
  ) {
    return {
      status: "conflict" as const,
      loss: { code: "hand_code_requires_review", nodes: [region.id] } satisfies Loss,
    };
  }
  return { status: "preserved" as const, content: region.content, digest: sha256(region.content) };
}
