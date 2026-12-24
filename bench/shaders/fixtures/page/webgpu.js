// The same jobs in WebGPU. Experimental: used for comparison only.
(() => {
  const VERTEX = `@vertex fn main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(select(-1.0, 3.0, i == 1u), select(-1.0, 3.0, i == 2u), 0.0, 1.0);
}`;
  let device = null;
  let losses = [];
  async function open() {
    if (device) return null;
    if (!navigator.gpu) return "webgpu_not_exposed";
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return "webgpu_adapter_unavailable";
    const timed = adapter.features.has("timestamp-query");
    const opened = await adapter.requestDevice({ requiredFeatures: timed ? ["timestamp-query"] : [] });
    opened.lost.then(({ reason }) => {
      losses.push(reason);
      if (device === opened) device = null;
    });
    device = opened;
    return null;
  }

  // The committed shaders all read one block named `u`, and WebGPU does not check its content.
  const FIELDS = { u_resolution: ["resolution", "vec2"], u_seed: ["seed", "uint"], u_scale: ["scale", "float"] };
  function uniformProblem({ fragment, wgsl, uniforms = {} }) {
    for (const name of Object.keys(uniforms)) if (!FIELDS[name]) return `${name} is not used`;
    for (const [name, [field, type]] of Object.entries(FIELDS)) {
      const [read, given] = [new RegExp(`\\bu\\.${field}\\b`).test(wgsl), uniforms[name]];
      // Row order differs from WebGL, so WGSL may need the size where GLSL does not. The
      // runner then fills it in.
      const filled = name === "u_resolution" && !fragment.includes(name);
      if (read && !given && !filled) return `${name} is not set`;
      if (!read && given) return `${name} is not used`;
      if (given && given.type !== type) return `${name} is not a ${given.type}`;
    }
    return null;
  }

  async function run(job) {
    const missing = await open();
    if (missing) return { outcome: "unsupported", detail: missing };
    const d = device;
    const owned = [];
    const own = (o) => (owned.push(o), o);
    try {
      const module = d.createShaderModule({ code: job.wgsl });
      const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === "error");
      if (errors.length > 0) {
        return { outcome: "compile_error",
          detail: errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join("\n") };
      }
      const wrong = uniformProblem(job);
      if (wrong) return { outcome: "uniform_error", detail: wrong };
      d.pushErrorScope("validation");
      const pipeline = await d.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module: d.createShaderModule({ code: VERTEX }) },
        fragment: { module, targets: [{ format: "rgba32float" }] },
      });
      const block = new ArrayBuffer(16);
      new Float32Array(block, 0, 2).set(job.uniforms?.u_resolution?.value ?? [job.width, job.height]);
      new Uint32Array(block, 8, 1)[0] = job.uniforms?.u_seed?.value ?? 0;
      new Float32Array(block, 12, 1)[0] = job.uniforms?.u_scale?.value ?? 0;
      const uniforms = own(d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
      d.queue.writeBuffer(uniforms, 0, block);
      const target = own(d.createTexture({ size: [job.width, job.height], format: "rgba32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }));
      const bytesPerRow = Math.ceil((job.width * 16) / 256) * 256;
      const out = own(d.createBuffer({ size: bytesPerRow * job.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
      const timed = d.features.has("timestamp-query");
      const stamps = timed ? own(d.createQuerySet({ type: "timestamp", count: 2 })) : null;
      const resolved = timed ? own(d.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })) : null;
      const times = timed ? own(d.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })) : null;
      const encoder = d.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }],
        ...(timed ? { timestampWrites: { querySet: stamps, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {}),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, d.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: uniforms } }] }));
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer({ texture: target }, { buffer: out, bytesPerRow }, [job.width, job.height]);
      if (timed) {
        encoder.resolveQuerySet(stamps, 0, 2, resolved, 0);
        encoder.copyBufferToBuffer(resolved, 0, times, 0, 16);
      }
      d.queue.submit([encoder.finish()]);
      const invalid = await d.popErrorScope();
      if (invalid) return { outcome: "gl_error", detail: invalid.message };
      await out.mapAsync(GPUMapMode.READ);
      const rows = new Float32Array(out.getMappedRange());
      const values = [];
      // Rows come back from the top. Flip them to match WebGL, which reads from the bottom.
      for (let y = job.height - 1; y >= 0; y--) {
        values.push(...rows.subarray((y * bytesPerRow) / 4, (y * bytesPerRow) / 4 + job.width * 4));
      }
      let gpuNanoseconds = null;
      if (timed) {
        await times.mapAsync(GPUMapMode.READ);
        const [from, to] = new BigUint64Array(times.getMappedRange());
        gpuNanoseconds = Number(to - from);
      }
      return { outcome: "ran", detail: null, values, gpuNanoseconds };
    } catch (error) {
      if (device !== d) return { outcome: "context_lost", detail: null };
      return { outcome: "gl_error", detail: String(error && error.message) };
    } finally {
      for (const o of owned) o.destroy();
    }
  }

  async function lose(job) {
    losses = [];
    const before = await run(job);
    if (before.outcome !== "ran") return before;
    const d = device;
    d.destroy();
    await d.lost;
    const events = ["lost", ...losses];
    return { outcome: "ran", detail: null, events, before, after: await run(job) };
  }
  window.webgpuBench = { run, lose };
})();
