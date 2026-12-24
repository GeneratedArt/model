#version 300 es
// The same four octaves with the row products shared between corners and powers of two
// carried along. It must give the values of fbm.frag.
precision highp float;
precision highp int;
uniform vec2 u_resolution;
uniform uint u_seed;
uniform float u_scale;
out vec4 color;
vec2 finish(uvec2 h) {
  h = (h ^ (h >> 13)) * 1274126177u;
  h ^= h >> 16;
  return vec2(h >> 8) / 16777216.0;
}
void main() {
  vec2 p = gl_FragCoord.xy / u_resolution * u_scale;
  uint base = u_seed * 2246822519u;
  float sum = 0.0;
  float weight = 0.5;
  for (int i = 0; i < 4; i++) {
    uvec2 cell = uvec2(floor(p));
    vec2 f = fract(p);
    vec2 w = f * f * (3.0 - 2.0 * f);
    uvec2 row = uvec2(cell.x, cell.x + 1u) * 374761393u + base + cell.y * 668265263u;
    vec2 edge = mix(finish(row), finish(row + 668265263u), w.y);
    sum += mix(edge.x, edge.y, w.x) * weight;
    p *= 2.0;
    weight *= 0.5;
  }
  color = vec4(vec3(sum), 1.0);
}
