// The same picture. In WebGPU, position counts down from the top left.
struct Uniforms { resolution: vec2f, seed: u32, scale: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
@fragment fn main(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let uv = vec2f(at.x, u.resolution.y - at.y) / u.resolution;
  return vec4f(uv, uv.x * uv.y, 1.0);
}
