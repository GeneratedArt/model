#version 300 es
// Work per pixel grows with u_steps, to test that a budget is respected.
precision highp float;
uniform int u_steps;
out vec4 color;
void main() {
  float x = gl_FragCoord.x * 0.001;
  for (int i = 0; i < u_steps; i++) x = fract(x * 1.0001 + 0.1234);
  color = vec4(x, 0.0, 0.0, 1.0);
}
