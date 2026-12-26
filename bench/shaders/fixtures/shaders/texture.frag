#version 300 es
// Reads one texel per pixel, by index, so filtering cannot hide a mistake.
precision highp float;
uniform sampler2D u_image;
out vec4 color;
void main() {
  color = texelFetch(u_image, ivec2(gl_FragCoord.xy) % textureSize(u_image, 0), 0);
}
