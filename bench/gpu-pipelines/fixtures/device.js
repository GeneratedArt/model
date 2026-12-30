/* Only the original built-in #202 fixtures use this page. */
globalThis.runFixture = async ({ name, width, height, inputs, vertex, fragment, compute }) => {
  const started = performance.now();
  if (name === "particles" || name === "reduction") {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) return { status: "unavailable", reason: "webgpu_adapter_unavailable" };
    const device = await adapter.requestDevice();
    const held = [];
    let lost = null;
    void device.lost.then((info) => { lost = info.reason; });
    const outputCount = name === "reduction" ? 1 : width * height;
    try {
      device.pushErrorScope("validation");
      const source = device.createShaderModule({ code: compute });
      const diagnostics = await source.getCompilationInfo();
      if (diagnostics.messages.some(({ type }) => type === "error")) {
        await device.popErrorScope();
        return { status: "compile_error", diagnostics: diagnostics.messages.map(({ message, lineNum }) => ({ message, lineNum })) };
      }
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto", compute: { module: source, entryPoint: name === "reduction" ? "reduce" : "update" },
      });
      const buffer = (size, usage) => {
        const created = device.createBuffer({ size, usage });
        held.push(created);
        return created;
      };
      const uniforms = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const points = buffer(width * height * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const output = buffer(outputCount * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const result = buffer(outputCount * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(uniforms, 0, Uint32Array.of(width, height, width * height, 0));
      device.queue.writeBuffer(points, 0, Uint32Array.from(inputs.source));
      const bindings = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [uniforms, points, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindings);
      if (name === "reduction") pass.dispatchWorkgroups(1, 1, 1);
      else pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 4), 1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, result, 0, outputCount * 4);
      device.queue.submit([encoder.finish()]);
      const validation = await device.popErrorScope();
      if (validation) return { status: "validation_error", reason: validation.message };
      await result.mapAsync(GPUMapMode.READ);
      const values = Array.from(new Uint32Array(result.getMappedRange()));
      result.unmap();
      const { vendor, architecture, description, isFallbackAdapter } = adapter.info;
      return {
        status: lost === null ? "ran" : "context_lost", api: "webgpu", logicalPasses: [{ id: name === "reduction" ? "reduce" : "particle-update", values }],
        adapter: [vendor, architecture, description].filter(Boolean).join(" ") || null, fallback: Boolean(isFallbackAdapter),
        precision: "u32", elapsedMs: performance.now() - started, deviceTime: null,
        features: [...adapter.features].sort(), resourceBytes: 16 + width * height * 4 + outputCount * 8,
      };
    } catch (error) {
      return { status: lost === null ? "device_error" : "context_lost", reason: String(error) };
    } finally {
      for (const resource of held) resource.destroy();
      device.destroy();
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false });
  if (!gl) return { status: "unavailable", reason: "webgl2_unavailable" };
  const extension = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null;
  const shaders = [], textures = [];
  const program = gl.createProgram(), fbo = gl.createFramebuffer(), vao = gl.createVertexArray();
  try {
    for (const [kind, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(kind);
      shaders.push(shader);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return { status: "compile_error", reason: gl.getShaderInfoLog(shader) };
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return { status: "link_error", reason: gl.getProgramInfoLog(program) };
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, width, height);
    const texture = (data) => {
      const image = gl.createTexture();
      textures.push(image);
      gl.bindTexture(gl.TEXTURE_2D, image);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, width, height, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      return image;
    };
    const original = texture(Uint32Array.from(inputs.source));
    const history = name === "feedback" ? texture(Uint32Array.from(inputs.history)) : original;
    const scratch = [texture(null), texture(null)];
    gl.uniform1i(gl.getUniformLocation(program, "source"), 0);
    gl.uniform1i(gl.getUniformLocation(program, "prior"), 1);
    gl.uniform2i(gl.getUniformLocation(program, "extent"), width, height);
    const passes = name === "blur" ? [["blur-x", 0], ["blur-y", 1]] : [["feedback", 2], ["feedback-repeat", 2]];
    const logicalPasses = passes.map(([id, mode], index) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, name === "blur" && index > 0 ? scratch[0] : original);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, name === "feedback" && index > 0 ? scratch[0] : history);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, scratch[index], 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error("integer_color_framebuffer");
      gl.uniform1i(gl.getUniformLocation(program, "mode"), mode);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const format = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT);
      const channels = format === gl.RED_INTEGER ? 1 : 4;
      const bytes = new Uint32Array(width * height * channels);
      gl.readPixels(0, 0, width, height, channels === 1 ? gl.RED_INTEGER : gl.RGBA_INTEGER, gl.UNSIGNED_INT, bytes);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("integer_readback");
      return { id, values: Array.from({ length: width * height }, (_, i) => bytes[i * channels]) };
    });
    return { status: "ran", api: "webgl2", adapter, fallback: null, logicalPasses,
      precision: "u32", rows: "lower-left storage order", elapsedMs: performance.now() - started,
      deviceTime: null, resourceBytes: textures.length * width * height * 4 };
  } catch (error) {
    return { status: gl.isContextLost() ? "context_lost" : "gl_error", reason: String(error), adapter };
  } finally {
    for (const tex of textures) gl.deleteTexture(tex);
    for (const shader of shaders) gl.deleteShader(shader);
    gl.deleteVertexArray(vao);
    gl.deleteFramebuffer(fbo);
    gl.deleteProgram(program);
  }
};

globalThis.runVertex = async (code) => {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { status: "unavailable", reason: "webgpu_adapter_unavailable" };
  const device = await adapter.requestDevice();
  const held = [];
  const buffer = (size, usage) => {
    const created = device.createBuffer({ size, usage });
    held.push(created);
    return created;
  };
  const width = 64, height = 40;
  const target = device.createTexture({
    size: [width, height], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  try {
    const shader = device.createShaderModule({ code });
    const check = await shader.getCompilationInfo();
    if (check.messages.some((m) => m.type === "error"))
      return { status: "compile_error", reason: check.messages.map(({ lineNum, message }) => `${lineNum} ${message}`).join("\n") };
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: {
        module: shader, entryPoint: "vertex",
        buffers: [0, 1].map((shaderLocation) => ({
          arrayStride: 8, stepMode: shaderLocation === 0 ? "vertex" : "instance",
          attributes: [{ shaderLocation, format: "float32x2", offset: 0 }],
        })),
      },
      fragment: { module: shader, entryPoint: "pixel", targets: [{ format: "rgba8unorm" }] },
    });
    const uniforms = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const vert = buffer(48, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
    const offset = buffer(24, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
    const readback = buffer(width * height * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(uniforms, 0, Float32Array.of(width, height, 4, 0.25));
    device.queue.writeBuffer(vert, 0, Float32Array.of(0,0,6,0,0,6,0,6,6,0,6,6));
    device.queue.writeBuffer(offset, 0, Float32Array.of(10,8,32,12,50,24));
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: uniforms } }],
    });
    const commands = device.createCommandEncoder();
    const pass = commands.beginRenderPass({
      colorAttachments: [{ view: target.createView(), loadOp: "clear", clearValue: [0,0,0,1], storeOp: "store" }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.setVertexBuffer(0, vert);
    pass.setVertexBuffer(1, offset);
    pass.draw(6, 3);
    pass.end();
    commands.copyTextureToBuffer({ texture: target }, { buffer: readback, bytesPerRow: width*4 }, [width, height]);
    device.queue.submit([commands.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint8Array(readback.getMappedRange()));
    readback.unmap();
    return { status: "ran", width, height, values, precision: "f32-vertex/rgba8", fallback: adapter.info.isFallbackAdapter,
      adapter: [adapter.info.vendor,adapter.info.architecture].join(" ") };
  } catch (error) {
    return { status: "device_error", reason: String(error) };
  } finally {
    for (const resource of held) resource.destroy();
    target.destroy();
    device.destroy();
  }
};
