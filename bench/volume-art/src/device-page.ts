// Trusted, fixed synthetic benchmark code installed in the offline BrowserLab.
export const VOLUME_DEVICE_PAGE = String.raw`
const FULLSCREEN = [0, 0.5, 1, 0];
const WIDTH = 8, HEIGHT = 8, warmup = 4, frames = 24;
const allocations = { voxelBytes: 24, uniformBytes: 64, colorBytes: WIDTH * HEIGHT * 16 };
function median(samples) {
  return [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}
function readback(values, timings, bytes, adapter, adapterClass) {
  return { outcome: "observed", values, adapter, adapterClass, warmup, frames,
    medianFrameReadbackMs: median(timings), bytes };
}
function webgl(fragment, data, uniforms) {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH; canvas.height = HEIGHT;
  const gl = canvas.getContext("webgl2", { antialias: false });
  if (!gl) return { outcome: "blocked", reason: "webgl2-unavailable" };
  if (!gl.getExtension("EXT_color_buffer_float")) return { outcome: "blocked", reason: "float-render-target-unavailable" };
  const debug = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null;
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, "#version 300 es\nvoid main(){ vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2)); gl_Position=vec4(p*2.0-1.0,0.0,1.0); }"));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.bindVertexArray(gl.createVertexArray());
  const block = gl.getUniformBlockIndex(program, "Ray");
  if (gl.getActiveUniformBlockParameter(program, block, gl.UNIFORM_BLOCK_DATA_SIZE) !== 64) throw Error("uniform-size");
  const ubo = gl.createBuffer();
  gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
  gl.bufferData(gl.UNIFORM_BUFFER, new Float32Array(uniforms), gl.STATIC_DRAW);
  gl.uniformBlockBinding(program, block, 0);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
  for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, axis, gl.CLAMP_TO_EDGE);
  for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, key, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, 3, 2, 4, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(data));
  gl.uniform1i(gl.getUniformLocation(program, "density"), 0);
  const target = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, target);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, WIDTH, HEIGHT);
  const buffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error("incomplete-framebuffer");
  const timings = [], rgba = new Float32Array(WIDTH * HEIGHT * 4);
  for (let frame = -warmup; frame < frames; frame++) {
    const t = performance.now();
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.FLOAT, rgba);
    if (frame >= 0) timings.push(performance.now() - t);
    if (gl.getError() !== gl.NO_ERROR) throw Error("volume-webgl-error");
  }
  return readback([...rgba], timings, allocations, adapter, null);
}
async function webgpu(fragment, data, uniforms) {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { outcome: "blocked", reason: "webgpu-adapter-unavailable" };
  const device = await adapter.requestDevice();
  const info = adapter.info;
  const label = [info.vendor, info.architecture, info.description].filter(Boolean).join(" ");
  try {
    const vertex = device.createShaderModule({ code: "@vertex fn main(@builtin(vertex_index) n:u32) -> @builtin(position) vec4f {let xy=vec2f(f32((n<<1u)&2u),f32(n&2u));return vec4f(xy*2.0-1.0,0.0,1.0);}" });
    const module = device.createShaderModule({ code: fragment });
    const messages = (await module.getCompilationInfo()).messages;
    if (messages.some((entry) => entry.type === "error")) throw Error(messages.map((entry) => entry.message).join(" "));
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto", vertex: { module: vertex, entryPoint: "main" },
      fragment: { module, entryPoint: "pixel", targets: [{ format: "rgba32float" }] },
    });
    const ubo = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(ubo, 0, new Float32Array(uniforms));
    const density = device.createTexture({
      size: [3, 2, 4], dimension: "3d", format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: density }, new Uint8Array(data), { bytesPerRow: 3, rowsPerImage: 2 }, [3, 2, 4]);
    const bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: density.createView() },
      { binding: 2, resource: device.createSampler({ minFilter: "linear", magFilter: "linear" }) },
    ] });
    const color = device.createTexture({
      size: [WIDTH, HEIGHT], format: "rgba32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const buffer = device.createBuffer({ size: 256 * HEIGHT, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const timings = [], rgba = [];
    for (let frame = -warmup; frame < frames; frame++) {
      const t = performance.now();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [
        { view: color.createView(), loadOp: "clear", clearValue: FULLSCREEN, storeOp: "store" },
      ] });
      pass.setPipeline(pipeline); pass.setBindGroup(0, bindGroup); pass.draw(3); pass.end();
      encoder.copyTextureToBuffer({ texture: color }, { buffer, bytesPerRow: 256 }, [WIDTH, HEIGHT]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      if (frame === frames - 1) {
        const observed = new Float32Array(buffer.getMappedRange());
        for (let i = 0; i < HEIGHT; i++) rgba.push(...observed.slice(i * 64, i * 64 + WIDTH * 4));
      }
      buffer.unmap();
      if (frame >= 0) timings.push(performance.now() - t);
    }
    return readback(rgba, timings, { ...allocations, readbackBytes: 256 * HEIGHT }, label, info.isFallbackAdapter ? "software" : null);
  } finally { device.destroy(); }
}
window.volumeDevice = { webgl, webgpu };
`;
