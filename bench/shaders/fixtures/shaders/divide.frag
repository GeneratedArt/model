#version 300 es
// Divides by zero on the middle column of an odd-width target.
precision highp float;
uniform vec2 u_resolution;
out vec4 color;
void main() {
  color = vec4(1.0 / (gl_FragCoord.x - u_resolution.x * 0.5), 0.0, 0.0, 1.0);
}
