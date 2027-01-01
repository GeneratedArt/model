/* Invoked only with checked-in, generated field fixtures and internally packed uniforms. */
globalThis.runField = async ({ target, vertex, fragment, wgsl, uniformBytes, width, height }) => {
  const started = performance.now();
  if (target === "glsl-es") {
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width, height });
    const gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: false });
    if (!gl) return { status: "unavailable", reason: "webgl2_unavailable" };
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    const adapter = extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null;
    const program = gl.createProgram(), uniforms = gl.createBuffer(), vao = gl.createVertexArray();
    const shaders = [];
    try {
      for (const [type, source, file] of [[gl.VERTEX_SHADER, vertex, "field.vert"], [gl.FRAGMENT_SHADER, fragment, "field.frag"]]) {
        const shader = gl.createShader(type);
        shaders.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
          return { status: "compile_error", file, reason: gl.getShaderInfoLog(shader) };
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS))
        return { status: "link_error", reason: gl.getProgramInfoLog(program) };
      gl.useProgram(program);
      const block = gl.getUniformBlockIndex(program, "Scene");
      if (block === gl.INVALID_INDEX || gl.getActiveUniformBlockParameter(program, block, gl.UNIFORM_BLOCK_DATA_SIZE) !== uniformBytes.length)
        return { status: "binding_error", reason: "Scene block byte extent" };
      gl.uniformBlockBinding(program, block, 0);
      gl.bindBuffer(gl.UNIFORM_BUFFER, uniforms);
      gl.bufferData(gl.UNIFORM_BUFFER, Uint8Array.from(uniformBytes), gl.STATIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, uniforms);
      gl.bindVertexArray(vao);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.DITHER);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const raw = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      if (gl.getError() !== gl.NO_ERROR) return { status: "device_error", reason: "field_readback" };
      const pixels = [];
      for (let y = height - 1; y >= 0; y--) pixels.push(...raw.subarray(y * width * 4, (y + 1) * width * 4));
      return { status: "ran", pixels, adapter, fallback: null, elapsedMs: performance.now() - started };
    } finally {
      for (const shader of shaders) gl.deleteShader(shader);
      gl.deleteProgram(program);
      gl.deleteBuffer(uniforms);
      gl.deleteVertexArray(vao);
    }
  }

  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { status: "unavailable", reason: "webgpu_adapter_unavailable" };
  const device = await adapter.requestDevice();
  const stride = Math.ceil(width * 4 / 256) * 256;
  const image = device.createTexture({
    size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const scene = device.createBuffer({ size: uniformBytes.length, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const capture = device.createBuffer({ size: stride * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    const shader = device.createShaderModule({ code: wgsl });
    const diagnostics = await shader.getCompilationInfo();
    const errors = diagnostics.messages.filter(({ type }) => type === "error");
    if (errors.length)
      return { status: "compile_error", file: "field.wgsl", reason: errors.map(({ lineNum, linePos, message }) => `${lineNum}:${linePos} ${message}`).join("\n") };
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module: shader, entryPoint: "vertex" },
      fragment: { module: shader, entryPoint: "pixel", targets: [{ format: "rgba8unorm" }] },
    });
    device.pushErrorScope("validation");
    device.queue.writeBuffer(scene, 0, Uint8Array.from(uniformBytes));
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: scene } }],
    });
    const commands = device.createCommandEncoder();
    const pass = commands.beginRenderPass({
      colorAttachments: [{ view: image.createView(), loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store" }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.draw(3);
    pass.end();
    commands.copyTextureToBuffer({ texture: image }, { buffer: capture, bytesPerRow: stride }, [width, height]);
    device.queue.submit([commands.finish()]);
    const validation = await device.popErrorScope();
    if (validation) return { status: "binding_error", reason: validation.message };
    await capture.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(capture.getMappedRange());
    const pixels = [];
    for (let y = 0; y < height; y++) pixels.push(...raw.subarray(y * stride, y * stride + width * 4));
    capture.unmap();
    const { vendor, architecture, description, isFallbackAdapter } = adapter.info;
    return {
      status: "ran", pixels, adapter: [vendor, architecture, description].filter(Boolean).join(" ") || null,
      fallback: Boolean(isFallbackAdapter), elapsedMs: performance.now() - started,
    };
  } catch (error) {
    return { status: "device_error", reason: String(error) };
  } finally {
    capture.destroy();
    scene.destroy();
    image.destroy();
    device.destroy();
  }
};
