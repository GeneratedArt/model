#version 300 es
// An engine may run mediump at full precision, which hides the rounding a phone would show.
// Red is the full-precision value. Green rounds the same position to 16 bits first.
precision highp float;
uniform float u_scale;
out vec4 color;
float half16(float v) { return unpackHalf2x16(packHalf2x16(vec2(v, 0.0))).x; }
void main() {
  float at = gl_FragCoord.x * u_scale;
  color = vec4(fract(at), fract(half16(at)), 0.0, 1.0);
}
