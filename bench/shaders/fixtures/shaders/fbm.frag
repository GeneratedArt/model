#version 300 es
// Four octaves of value noise, written plainly. This is the reference for fbm-fast.
precision highp float;
precision highp int;
uniform vec2 u_resolution;
uniform uint u_seed;
uniform float u_scale;
out vec4 color;
float corner(ivec2 cell) {
  uint h = uint(cell.x) * 374761393u + uint(cell.y) * 668265263u + u_seed * 2246822519u;
  h = (h ^ (h >> 13)) * 1274126177u;
  h ^= h >> 16;
  return float(h >> 8) / 16777216.0;
}
float noise(vec2 p) {
  ivec2 cell = ivec2(floor(p));
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(corner(cell), corner(cell + ivec2(1, 0)), w.x),
    mix(corner(cell + ivec2(0, 1)), corner(cell + ivec2(1, 1)), w.x),
    w.y);
}
void main() {
  vec2 p = gl_FragCoord.xy / u_resolution * u_scale;
  float sum = 0.0;
  for (int i = 0; i < 4; i++) sum += noise(p * exp2(float(i))) * exp2(-float(i + 1));
  color = vec4(vec3(sum), 1.0);
}
