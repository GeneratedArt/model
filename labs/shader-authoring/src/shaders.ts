import { structuredDigest } from "../../../packages/contracts/src/index.ts";

import {
  FIELD_PROFILES,
  GLSL_FIELDS,
  WGSL_FIELDS,
  MAX_FIELD_EVALUATIONS,
  sampleExtraField,
  type FieldEffect,
} from "./fields.ts";

export type ShaderEffect =
  "gradient" | "distance" | "displacement" | "feedback" | "compute" | FieldEffect;
export type ShaderTarget = "glsl-es" | "wgsl";
type Stage = "fragment" | "vertex" | "compute";
export interface Uniforms {
  readonly width: number;
  readonly height: number;
  readonly phase: number;
  readonly gain: number;
  readonly colour: readonly [number, number, number, number];
}

export const UNIFORM_LAYOUT = {
  byteLength: 32,
  alignment: 16,
  fields: [
    { name: "viewport", type: "vec2f", offset: 0, bytes: 8 },
    { name: "phase", type: "f32", offset: 8, bytes: 4 },
    { name: "gain", type: "f32", offset: 12, bytes: 4 },
    { name: "colour", type: "vec4f", offset: 16, bytes: 16 },
  ],
} as const;

export interface HostBindings {
  readonly width: number;
  readonly height: number;
  readonly frame: number;
  readonly uniformFrame: number;
  readonly bufferBytes: number;
  readonly layout: readonly { readonly name: string; readonly offset: number }[];
  readonly readTexture: string | null;
  readonly writeTexture: string | null;
  readonly previousFrame: number | null;
  readonly workgroup: readonly [number, number, number] | null;
  readonly dispatch: readonly [number, number, number] | null;
  readonly storageBytes?: number;
  readonly contextLost?: boolean;
}

function viewport(width: number, height: number) {
  return (
    [width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 2048) &&
    width * height <= 1_048_576
  );
}
export function packUniforms(u: Uniforms): Uint8Array {
  if (
    !viewport(u.width, u.height) ||
    !Number.isFinite(u.phase) ||
    u.phase < 0 ||
    u.phase > 1 ||
    !Number.isFinite(u.gain) ||
    u.gain < 0 ||
    u.gain > 4 ||
    (u.colour.length as number) !== 4 ||
    !u.colour.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1)
  ) {
    throw new Error("invalid_scene_uniforms");
  }
  const bytes = new Uint8Array(UNIFORM_LAYOUT.byteLength);
  const buffer = new DataView(bytes.buffer);
  [u.width, u.height, u.phase, u.gain, ...u.colour].forEach((value, i) => {
    buffer.setFloat32(i * 4, value, true);
  });
  return bytes;
}

const GLSL_UNIFORM = `layout(std140) uniform Scene {
  vec2 viewport;
  float phase;
  float gain;
  vec4 colour;
};`;
const WGSL_UNIFORM = `struct Scene {
  viewport: vec2f,
  phase: f32,
  gain: f32,
  colour: vec4f,
}
@group(0) @binding(0) var<uniform> scene: Scene;`;

const GLSL_VERT = `#version 300 es
precision highp float;
void main() {
  vec2 corners[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  gl_Position = vec4(corners[gl_VertexID], 0.0, 1.0);
}
`;
const WGSL_VERT = `@vertex
fn vertex(@builtin(vertex_index) n: u32) -> @builtin(position) vec4f {
  let corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[n], 0.0, 1.0);
}
`;

const GLSL_VISUAL = {
  ...GLSL_FIELDS,
  gradient: "float value = clamp((uv.x + uv.y) * gain * 0.5, 0.0, 1.0);",
  distance: "float value = max(0.0, 1.0 - abs(length(uv - vec2(0.5)) - 0.25) * 32.0 * gain);",
  displacement: "float value = 1.0;",
  feedback: `ivec2 cell = ivec2(gl_FragCoord.xy);
  vec3 remembered = texelFetch(history, cell, 0).rgb;
  float value = 1.0 - distance(uv, vec2(0.5));
  result = vec4(mix(colour.rgb * value, remembered, clamp(gain, 0.0, 0.95)), colour.a);`,
};
const WGSL_VISUAL = {
  ...WGSL_FIELDS,
  gradient: "let value = clamp((uv.x + uv.y) * scene.gain * 0.5, 0.0, 1.0);",
  distance: "let value = max(0.0, 1.0 - abs(length(uv - vec2f(0.5)) - 0.25) * 32.0 * scene.gain);",
  displacement: "let value = 1.0;",
  feedback: `let cell = vec2i(position.xy);
  let remembered = textureLoad(history, cell, 0).rgb;
  let value = 1.0 - distance(uv, vec2f(0.5));
  return vec4f(mix(scene.colour.rgb * value, remembered, clamp(scene.gain, 0.0, 0.95)), scene.colour.a);`,
};

export function authorShader(target: ShaderTarget, effect: ShaderEffect) {
  if (
    !["glsl-es", "wgsl"].includes(target) ||
    (effect !== "compute" && !Object.hasOwn(GLSL_VISUAL, effect))
  ) {
    throw new Error("unknown_shader_profile");
  }
  if (effect === "compute" && target === "glsl-es") {
    return { status: "blocked" as const, loss: "webgl2_has_no_compute_stage" };
  }
  const feedback = effect === "feedback";
  const stage: Stage =
    effect === "compute" ? "compute" : effect === "displacement" ? "vertex" : "fragment";
  const files: Record<string, string> = {};
  if (effect === "compute") {
    files["field.wgsl"] = `${WGSL_UNIFORM}
@group(0) @binding(1) var<storage, read_write> values: array<f32>;
@compute @workgroup_size(8, 8, 1)
fn write_field(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2u(scene.viewport);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let index = id.y * size.x + id.x;
  if (index >= arrayLength(&values)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / scene.viewport;
  values[index] = clamp((uv.x + uv.y) * scene.gain * 0.5, 0.0, 1.0);
}
`;
  } else if (target === "glsl-es") {
    files["field.vert"] =
      effect === "displacement"
        ? `#version 300 es
precision highp float;
${GLSL_UNIFORM}
void main() {
  vec2 points[3] = vec2[3](vec2(-0.7,-0.5), vec2(0.7,-0.5), vec2(0.0,0.6));
  vec2 p = points[gl_VertexID];
  p.y += sin(p.x + phase * 6.28318530718) * gain * 0.08;
  gl_Position = vec4(p, 0.0, 1.0);
}
`
        : GLSL_VERT;
    files["field.frag"] = `#version 300 es
precision highp float;
${GLSL_UNIFORM}
${feedback ? "uniform highp sampler2D history;" : ""}
out vec4 result;
void main() {
  vec2 uv = vec2(gl_FragCoord.x / viewport.x, 1.0 - gl_FragCoord.y / viewport.y);
  ${GLSL_VISUAL[effect]}
${feedback ? "" : "  result = vec4(colour.rgb * value, colour.a);"}
}
`;
  } else {
    files["field.wgsl"] = `${WGSL_UNIFORM}
${feedback ? "@group(0) @binding(1) var history: texture_2d<f32>;" : ""}
${
  effect === "displacement"
    ? `@vertex
fn vertex(@builtin(vertex_index) n: u32) -> @builtin(position) vec4f {
  let points = array<vec2f, 3>(vec2f(-0.7,-0.5), vec2f(0.7,-0.5), vec2f(0.0,0.6));
  let p = points[n];
  return vec4f(p.x, p.y + sin(p.x + scene.phase * 6.28318530718) * scene.gain * 0.08, 0.0, 1.0);
}`
    : WGSL_VERT
}
@fragment
fn pixel(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let uv = position.xy / scene.viewport;
  ${WGSL_VISUAL[effect]}
${feedback ? "" : "  return vec4f(scene.colour.rgb * value, scene.colour.a);"}
}
`;
  }
  const host =
    target === "glsl-es"
      ? {
          dialect: "webgl2" as const,
          uniformBlock: "Scene",
          blockBinding: 0,
          previousTextureUnit: feedback ? 1 : null,
        }
      : {
          dialect: "webgpu" as const,
          group: 0,
          uniformBinding: 0,
          extraBinding: feedback || effect === "compute" ? 1 : null,
          extraKind: feedback
            ? ("sampled-texture" as const)
            : effect === "compute"
              ? ("storage-buffer" as const)
              : null,
        };
  const maps = Object.entries(files).flatMap(([file, source]) => {
    const lines = source.trimEnd().split("\n");
    if (target === "glsl-es") {
      const firstLine = lines.findIndex((line) => line === "void main() {") + 1;
      return [
        {
          file,
          firstLine,
          lastLine: lines.length,
          effect,
          stage: file.endsWith(".vert") ? "vertex" : "fragment",
        },
      ];
    }
    const starts = lines.flatMap((line, index) => {
      const declaration = /^@(vertex|fragment|compute)\b/u.exec(line)?.[1];
      return declaration === undefined ? [] : [{ firstLine: index + 1, stage: declaration }];
    });
    return starts.map((entry, index) => ({
      file,
      ...entry,
      lastLine: (starts[index + 1]?.firstLine ?? lines.length + 1) - 1,
      effect,
    }));
  });
  const adapter =
    target === "glsl-es"
      ? {
          api: "webgl2",
          entry: "bindScene(gl, program, buffer, bytes, history)",
          source: `export function bindScene(gl, program, buffer, bytes, history = null) {
  gl.useProgram(program);
  const scene = gl.getUniformBlockIndex(program, "Scene");
  if (scene === gl.INVALID_INDEX) throw new Error("Scene uniform block unavailable");
  gl.uniformBlockBinding(program, scene, 0);
  gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
  gl.bufferData(gl.UNIFORM_BUFFER, bytes, gl.DYNAMIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, buffer);
  ${
    feedback
      ? `gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, history);
  gl.uniform1i(gl.getUniformLocation(program, "history"), 1);`
      : ""
  }
}
`,
        }
      : {
          api: "webgpu",
          entry: "bindScene(device, layout, buffer, bytes, extra)",
          source: `export function bindScene(device, layout, buffer, bytes, extra = null) {
  device.queue.writeBuffer(buffer, 0, bytes);
  return device.createBindGroup({
    layout,
    entries: [
      { binding: 0, resource: { buffer, offset: 0, size: 32 } },
      ${feedback ? "{ binding: 1, resource: extra }," : effect === "compute" ? "{ binding: 1, resource: { buffer: extra } }," : ""}
    ],
  });
}
`,
        };
  return {
    status: "generated" as const,
    target,
    stage,
    effect,
    files,
    host,
    adapter,
    maps,
    layout: UNIFORM_LAYOUT,
    digest: structuredDigest("shader-authoring/v1/module", { files, host, adapter, effect }),
    evidence: { compiled: null, executed: null, verified: null },
  };
}

export function bindingDiagnostics(effect: ShaderEffect, host: HostBindings) {
  const issues: { code: string; stage: "host" | Stage }[] = [];
  if (host.contextLost === true) issues.push({ code: "context_lost", stage: "host" });
  if (!viewport(host.width, host.height)) issues.push({ code: "viewport_budget", stage: "host" });
  if (
    Object.hasOwn(FIELD_PROFILES, effect) &&
    FIELD_PROFILES[effect as FieldEffect].steps * host.width * host.height > MAX_FIELD_EVALUATIONS
  ) {
    issues.push({ code: "field_evaluation_budget", stage: "fragment" });
  }
  if (!Number.isSafeInteger(host.frame) || host.frame < 0 || host.frame !== host.uniformFrame) {
    issues.push({ code: "stale_uniforms", stage: "host" });
  }
  if (
    host.bufferBytes !== UNIFORM_LAYOUT.byteLength ||
    host.layout.length !== UNIFORM_LAYOUT.fields.length ||
    UNIFORM_LAYOUT.fields.some((field, i) => {
      const received = host.layout.at(i);
      return (
        received === undefined || received.name !== field.name || received.offset !== field.offset
      );
    })
  ) {
    issues.push({ code: "uniform_alignment", stage: "host" });
  }
  if (effect === "feedback") {
    if (!host.readTexture || !host.writeTexture || host.readTexture === host.writeTexture) {
      issues.push({ code: "feedback_alias", stage: "fragment" });
    }
    if (host.previousFrame !== host.frame - 1)
      issues.push({ code: "feedback_order", stage: "host" });
  } else if (host.readTexture !== null || host.writeTexture !== null) {
    issues.push({ code: "unexpected_texture", stage: "host" });
  }
  if (effect === "compute") {
    if (
      host.storageBytes !== host.width * host.height * 4 ||
      (host.storageBytes ?? 0) > 4_194_304
    ) {
      issues.push({ code: "storage_budget", stage: "compute" });
    }
    if (
      host.workgroup?.join("/") !== "8/8/1" ||
      host.dispatch?.join("/") !==
        [Math.ceil(host.width / 8), Math.ceil(host.height / 8), 1].join("/")
    ) {
      issues.push({ code: "dispatch_bounds", stage: "compute" });
    }
  } else if (host.workgroup !== null || host.dispatch !== null) {
    issues.push({ code: "unexpected_compute", stage: "host" });
  }
  return issues;
}

/** Analytic CPU comparisons in top-left normalized coordinates and linear RGBA. */
export function sampleField(
  effect: "gradient" | "distance" | "feedback" | FieldEffect,
  u: Uniforms,
  x: number,
  y: number,
  prior?: Uniforms["colour"],
) {
  packUniforms(u);
  if (![x, y].every((value) => Number.isFinite(value) && 0 <= value && value <= 1))
    throw new Error("coordinate_out_of_bounds");
  const distance = Math.hypot(x - 0.5, y - 0.5);
  const value =
    effect === "gradient"
      ? Math.min(1, ((x + y) * u.gain) / 2)
      : effect === "distance"
        ? Math.max(0, 1 - Math.abs(distance - 0.25) * 32 * u.gain)
        : effect === "feedback"
          ? 1 - distance
          : sampleExtraField(effect, x, y, u.gain, u.phase);
  const weight = effect === "feedback" ? Math.min(u.gain, 0.95) : 0;
  if (effect === "feedback" && prior === undefined) throw new Error("previous_frame_required");
  if (prior?.some((channel) => !Number.isFinite(channel) || channel < 0 || channel > 1))
    throw new Error("invalid_feedback_value");
  return [
    ...u.colour
      .slice(0, 3)
      .map((channel, i) => channel * value * (1 - weight) + (prior?.[i] ?? 0) * weight),
    u.colour[3],
  ];
}
