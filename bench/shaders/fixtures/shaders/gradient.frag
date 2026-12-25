#version 300 es
// Where is a pixel? gl_FragCoord is at pixel centers and counts up from the bottom left.
precision highp float;
uniform vec2 u_resolution;
out vec4 color;
void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  color = vec4(uv, uv.x * uv.y, 1.0);
}
