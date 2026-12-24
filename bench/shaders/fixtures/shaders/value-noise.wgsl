struct Uniforms { resolution: vec2f, seed: u32, scale: f32 }
@group(0) @binding(0) var<uniform> u: Uniforms;
fn corner(cell: vec2i) -> f32 {
  var h = u32(cell.x) * 374761393u + u32(cell.y) * 668265263u + u.seed * 2246822519u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h ^= h >> 16u;
  return f32(h >> 8u) / 16777216.0;
}
@fragment fn main(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2f(at.x, u.resolution.y - at.y) / u.resolution * u.scale;
  let cell = vec2i(floor(p));
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let n = mix(
    mix(corner(cell), corner(cell + vec2i(1, 0)), w.x),
    mix(corner(cell + vec2i(0, 1)), corner(cell + vec2i(1, 1)), w.x),
    w.y);
  return vec4f(vec3f(n), 1.0);
}
