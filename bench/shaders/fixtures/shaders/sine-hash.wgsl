struct Uniforms { resolution: vec2f, seed: u32, scale: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
@fragment fn main(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = floor(vec2f(at.x, u.resolution.y - at.y)) * u.scale;
  return vec4f(vec3f(fract(sin(dot(p, vec2f(12.9898, 78.233))) * 43758.5453)), 1.0);
}
