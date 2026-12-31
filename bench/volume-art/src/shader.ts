/** Premultiplied uniform-slab fixture. The host supplies the clipped ray interval in metres. */
export const VOLUME_SHADER = {
  version: 1,
  layout: { size: 16, step: 0, length: 4, gain: 8, density: 12 },
  limitations: ["uniform-density-only", "qualified-host-required", "source-only"],
  wgsl: `struct Ray { step: f32, length: f32, gain: f32, density: f32 }
@group(0) @binding(0) var<uniform> ray: Ray;
@fragment fn pixel() -> @location(0) vec4f {
  var accum = vec4f(0.0);
  var depth = 0.0;
  for(var i=0u; i<512u && depth<ray.length; i++) {
    let ds = min(ray.step, ray.length - depth);
    let alpha = 1.0 - exp(-ray.gain * ray.density * ds);
    let remain = (1.0 - accum.a) * alpha;
    accum += vec4f(vec3f(0.2,0.5,0.3)*remain,remain);
    depth += ds;
  }
  return accum;
}
`,
  glsl: `#version 300 es
precision highp float;
layout(std140) uniform Ray { float stepSize; float rayLength; float gain; float density; };
out vec4 sampleColour;
void main() {
  vec4 accum = vec4(0.0);
  float depth = 0.0;
  for(int i=0; i<512 && depth<rayLength; i++) {
    float ds = min(stepSize, rayLength - depth);
    float alpha = 1.0 - exp(-gain * density * ds);
    float remain = (1.0 - accum.a) * alpha;
    accum += vec4(vec3(0.2,0.5,0.3)*remain,remain);
    depth += ds;
  }
  sampleColour = accum;
}
`,
} as const;

/** One ray through a qualified local texture. uvwStep maps a physical metre into texture coordinates. */
export const TEXTURE_MARCH = {
  layout: { bytes: 64, enter: 0, uvwStep: 16, color: 32, params: 48 },
  texture: { type: "3d-filterable-float", address: "clamp-to-edge", transfer: "linear" },
  loss: "missing-bricks-require-slice-fallback",
  wgsl: `struct Ray {
  enter: vec4f,
  uvw_step: vec4f,
  tint: vec4f,
  params: vec4f,
}
@group(0) @binding(0) var<uniform> ray: Ray;
@group(0) @binding(1) var density: texture_3d<f32>;
@group(0) @binding(2) var linear_sampler: sampler;
@fragment fn pixel() -> @location(0) vec4f {
  var accum = vec4f(0.0);
  var depth = 0.0;
  for(var i=0u; i<512u && depth<ray.params.y; i++) {
    let ds = min(ray.params.x, ray.params.y-depth);
    let uvw = ray.enter.xyz + (depth+ds*0.5)*ray.uvw_step.xyz;
    let value = textureSampleLevel(density,linear_sampler,uvw,0.0).r;
    let a = (1.0-accum.a)*(1.0-exp(-value*ray.params.z*ds));
    accum += vec4f(ray.tint.rgb*a,a);
    depth += ds;
  }
  return accum;
}
`,
  glsl: `#version 300 es
precision highp float;
precision highp sampler3D;
layout(std140) uniform Ray { vec4 entry; vec4 uvwStep; vec4 tint; vec4 params; };
uniform sampler3D density;
out vec4 sampleColour;
void main() {
  vec4 accum = vec4(0.0);
  float depth = 0.0;
  for(int i=0; i<512 && depth<params.y; i++) {
    float ds = min(params.x, params.y-depth);
    vec3 uvw = entry.xyz + (depth+ds*0.5)*uvwStep.xyz;
    float value = textureLod(density,uvw,0.0).r;
    float a = (1.0-accum.a)*(1.0-exp(-value*params.z*ds));
    accum += vec4(tint.rgb*a,a);
    depth += ds;
  }
  sampleColour = accum;
}
`,
} as const;

export function packRay(
  entry: readonly number[],
  direction: readonly number[],
  tint: readonly number[],
  step: number,
  length: number,
  gain: number,
) {
  if (
    entry.length !== 3 ||
    direction.length !== 3 ||
    tint.length !== 3 ||
    !entry.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) ||
    !direction.every((v) => Number.isFinite(v) && Math.abs(v) <= 1000) ||
    !tint.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) ||
    ![step, length, gain].every(Number.isFinite) ||
    step < 0.001 ||
    length < 0 ||
    length > 100 ||
    gain < 0 ||
    gain > 16 ||
    Math.ceil(length / step) > 511 ||
    entry.some((v, i) => {
      const end = v + (direction[i] ?? 0) * length;
      return end < -1e-8 || end > 1 + 1e-8;
    })
  )
    throw new Error("unsupported_shader_ray");
  return Float32Array.from([...entry, 0, ...direction, 0, ...tint, 0, step, length, gain, 0]);
}
