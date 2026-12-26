#version 300 es
// The well-known one-line hash. It multiplies any error of sin() by 43758. An error of one
// unit in the last place is harmless. An error of 2^-11, which WGSL allows, changes every value.
precision highp float;
uniform float u_scale;
out vec4 color;
void main() {
  vec2 p = floor(gl_FragCoord.xy) * u_scale;
  color = vec4(vec3(fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453)), 1.0);
}
