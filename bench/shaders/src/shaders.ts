import { readFileSync } from "node:fs";
import type { FieldSettings } from "./reference.ts";
import { REFERENCE } from "./reference.ts";

/** The only shaders that can run here. There is no way to pass in source from elsewhere. */
export type ShaderName = keyof typeof REFERENCE | "fbm-fast" | "texture" | "divide" | "heavy";

export type Uniform =
  { type: "float" | "int" | "uint"; value: number } | { type: "vec2"; value: [number, number] };
export interface TextureImage {
  width: number;
  height: number;
  space: "srgb" | "linear";
  data: number[];
}
/** A deliberate fault: one exact replacement in a committed shader. */
export interface Edit {
  find: string;
  replace: string;
}
export interface Job {
  fragment: string;
  vertex?: string;
  wgsl: string | null;
  width: number;
  height: number;
  uniforms: Record<string, Uniform>;
  textures?: Record<string, TextureImage>;
  extensions?: string[];
  keepObjects?: boolean;
}

export const DEFAULTS: FieldSettings = { width: 32, height: 24, seed: 7, scale: 6 };

function source(file: string, edits: Edit[]): string {
  let text = readFileSync(new URL(`../fixtures/shaders/${file}`, import.meta.url), "utf8");
  for (const { find, replace } of edits) {
    if (text.split(find).length !== 2) throw new Error("an edit must match exactly once");
    text = text.replace(find, () => replace);
  }
  return text;
}

const HAS_WGSL: readonly ShaderName[] = ["gradient", "value-noise", "sine-hash"];

const NAMES: readonly ShaderName[] = [
  ...(Object.keys(REFERENCE) as (keyof typeof REFERENCE)[]),
  "fbm-fast",
  "texture",
  "divide",
  "heavy",
];
export const GRADIENT_TYPO = { find: "uv.x * uv.y", replace: "uv.x * uw.y" };
export const DROPPED_OCTAVE = { find: "i < 4", replace: "i < 3" };
const approvedFragments = new Set([
  ...NAMES.map((name) => source(`${name}.frag`, [])),
  source("fbm-fast.frag", [DROPPED_OCTAVE]),
  source("gradient.frag", [GRADIENT_TYPO]),
  source("gradient.frag", [{ find: "uv.x * uv.y", replace: "oops" }]),
  source("gradient.frag", [
    { find: "out vec4 color;", replace: "in vec2 v_never;\nout vec4 color;" },
    { find: "uv.x * uv.y", replace: "v_never.x" },
  ]),
]);
const gradientWgsl = source("gradient.wgsl", []);
const approvedWgsl = new Set([
  ...HAS_WGSL.map((name) => source(`${name}.wgsl`, [])),
  gradientWgsl.replace("uv.x * uv.y", "uw.y"),
]);

/** This browser lane accepts checked-in fixture source and enumerated test faults. */
export function isFixtureSource(job: Job, api: "webgl" | "webgpu"): boolean {
  return api === "webgl"
    ? job.vertex === undefined && approvedFragments.has(job.fragment)
    : job.wgsl !== null && approvedWgsl.has(job.wgsl);
}

export function shaderJob(
  name: ShaderName,
  settings: Partial<FieldSettings> = {},
  edits: Edit[] = [],
): Job {
  if (!NAMES.includes(name)) throw new Error("unknown_shader_fixture");
  const { width, height, seed, scale } = { ...DEFAULTS, ...settings };
  const fragment = source(`${name}.frag`, edits);
  const all: Record<string, Uniform> = {
    u_resolution: { type: "vec2", value: [width, height] },
    u_seed: { type: "uint", value: seed },
    u_scale: { type: "float", value: scale },
    u_steps: { type: "int", value: 100 },
  };
  return {
    fragment,
    wgsl: HAS_WGSL.includes(name) ? source(`${name}.wgsl`, []) : null,
    width,
    height,
    uniforms: Object.fromEntries(
      Object.entries(all).filter(([name]) => new RegExp(`uniform \\w+ ${name};`).test(fragment)),
    ),
  };
}

/** Bytes the job asks for. An estimate: drivers pad, compress and keep copies. */
export function estimatedBytes(job: Job): number {
  const images = Object.values(job.textures ?? {});
  return images.reduce((sum, t) => sum + t.width * t.height * 4, job.width * job.height * 16);
}
