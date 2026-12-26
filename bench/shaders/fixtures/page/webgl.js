// Runs one committed shader in WebGL2 and says exactly how far it got.
(() => {
  const FULLSCREEN = `#version 300 es
void main() {
  gl_Position = vec4(vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0), 0.0, 1.0);
}`;
  const canvas = document.createElement("canvas");
  let events = [];
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    events.push("lost");
  });
  canvas.addEventListener("webglcontextrestored", () => events.push("restored"));
  const gl = canvas.getContext("webgl2", { antialias: false, preserveDrawingBuffer: true });
  const stop = (outcome, detail) => ({ outcome, detail });
  const later = () => new Promise((done) => setTimeout(done, 0));

  const SETTERS = {
    float: ["FLOAT", "uniform1f"],
    vec2: ["FLOAT_VEC2", "uniform2f"],
    int: ["INT", "uniform1i"],
    uint: ["UNSIGNED_INT", "uniform1ui"],
  };

  function capabilities() {
    if (!gl) return null;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const precision = {};
    for (const p of ["LOW", "MEDIUM", "HIGH"]) {
      const f = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl[`${p}_FLOAT`]);
      precision[p.toLowerCase()] = { mantissaBits: f.precision, minExponent: f.rangeMin, maxExponent: f.rangeMax };
    }
    return {
      adapter: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null,
      extensions: gl.getSupportedExtensions().sort(),
      fragmentFloat: precision,
      limits: {
        textureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        textureUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
        fragmentUniformVectors: gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS),
        colorAttachments: gl.getParameter(gl.MAX_COLOR_ATTACHMENTS),
      },
    };
  }

  /** Build everything a job needs. Returns `{ draw, read, free }` or how it stopped. */
  function prepare(job) {
    if (!gl) return stop("unsupported", "webgl2");
    if (gl.isContextLost()) return stop("context_lost", null);
    // Requirements are checked before compiling, so a missing feature is not a bad shader.
    for (const name of ["EXT_color_buffer_float", ...(job.extensions ?? [])]) {
      if (!gl.getExtension(name)) return stop("unsupported", name);
    }
    if (Math.max(job.width, job.height) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) {
      return stop("unsupported", "texture size");
    }
    const owned = [];
    const own = (kind, object) => {
      owned.push([kind, object]);
      return object;
    };
    const free = () => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(null);
      gl.bindVertexArray(null);
      for (const [kind, object] of owned.reverse()) gl[`delete${kind}`](object);
    };
    const fail = (outcome, detail) => {
      free();
      return stop(outcome, detail);
    };

    const program = own("Program", gl.createProgram());
    for (const [type, source] of [
      [gl.VERTEX_SHADER, job.vertex ?? FULLSCREEN],
      [gl.FRAGMENT_SHADER, job.fragment],
    ]) {
      const shader = own("Shader", gl.createShader(type));
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
        return fail("compile_error", gl.getShaderInfoLog(shader));
      }
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      return fail("link_error", gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);

    // WebGL ignores a missing uniform and leaves an unset one at zero. Both are errors here.
    const active = new Map();
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const u = gl.getActiveUniform(program, i);
      active.set(u.name, u.type);
    }
    let unit = 0;
    for (const [name, type] of active) {
      if (type === gl.SAMPLER_2D) {
        const image = job.textures?.[name];
        if (!image) return fail("texture_error", `${name} has no image`);
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, own("Texture", gl.createTexture()));
        gl.texImage2D(gl.TEXTURE_2D, 0, image.space === "srgb" ? gl.SRGB8_ALPHA8 : gl.RGBA8,
          image.width, image.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(image.data));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.uniform1i(gl.getUniformLocation(program, name), unit++);
        continue;
      }
      const given = job.uniforms?.[name];
      if (!given) return fail("uniform_error", `${name} is not set`);
      const [expected, set] = SETTERS[given.type];
      if (type !== gl[expected]) return fail("uniform_error", `${name} is not a ${given.type}`);
      gl[set](gl.getUniformLocation(program, name), ...[given.value].flat());
    }
    for (const name of Object.keys(job.uniforms ?? {})) {
      if (!active.has(name)) return fail("uniform_error", `${name} is not used`);
    }

    gl.bindVertexArray(own("VertexArray", gl.createVertexArray()));
    gl.activeTexture(gl.TEXTURE0 + unit);
    const target = own("Texture", gl.createTexture());
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, job.width, job.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, own("Framebuffer", gl.createFramebuffer()));
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      return fail(gl.isContextLost() ? "context_lost" : "unsupported", "float target");
    }
    gl.viewport(0, 0, job.width, job.height);
    const draw = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
    const read = (width = job.width, height = job.height) => {
      const values = new Float32Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, values);
      return values;
    };
    return { outcome: "ready", draw, read, free };
  }

  function run(job) {
    const ready = prepare(job);
    if (ready.outcome !== "ready") return ready;
    ready.draw();
    const values = ready.read();
    const error = gl.getError();
    if (!job.keepObjects) ready.free();
    if (gl.isContextLost()) return stop("context_lost", null);
    if (error !== gl.NO_ERROR) return stop("gl_error", String(error));
    return { outcome: "ran", detail: null, values: Array.from(values) };
  }

  /** Warm frame times. Reading a pixel back waits for the work, so this is wall time. */
  async function time(job, { frames, warmup, budgetMs }) {
    const ready = prepare(job);
    if (ready.outcome !== "ready") return ready;
    const started = performance.now();
    const losses = events.length;
    // A lost context accepts every call and returns at once, which looks very fast.
    const broken = () => {
      if (gl.isContextLost() || events.length > losses) return stop("context_lost", null);
      const error = gl.getError();
      return error === gl.NO_ERROR ? null : stop("gl_error", String(error));
    };
    const once = () => {
      const from = performance.now();
      ready.draw();
      ready.read(1, 1);
      return performance.now() - from;
    };
    // A draw cannot be stopped, so time a small tile first and refuse if the whole would be
    // too much. One pixel shows the fixed cost. The tile grows until it clearly costs more.
    const tile = (width, height) => {
      gl.scissor(0, 0, width, height);
      once();
      return Math.min(once(), once());
    };
    gl.enable(gl.SCISSOR_TEST);
    const fixed = tile(1, 1);
    let predicted = 0;
    for (let part = 16; part >= 1; part /= 2) {
      const [w, h] = [Math.ceil(job.width / part), Math.ceil(job.height / part)];
      const extra = tile(w, h) - fixed;
      predicted = fixed + (Math.max(extra, 0) * job.width * job.height) / (w * h);
      if (extra > 2 || predicted > budgetMs * 10) break;
    }
    gl.disable(gl.SCISSOR_TEST);
    const samples = [];
    let outcome = "ran";
    let detail = null;
    if (predicted > budgetMs) {
      outcome = "over_budget";
      detail = "refused before the first full frame";
    } else {
      for (let i = 0; i < warmup + frames; i++) {
        const ms = once();
        if (i >= warmup) samples.push(ms);
        if (performance.now() - started > budgetMs && i + 1 < warmup + frames) {
          outcome = "over_budget";
          detail = "stopped between frames";
          break;
        }
      }
    }
    let fault = broken();
    const gpu = samples.length > 0 && !fault ? await gpuFrame(ready.draw) : { reason: "no_frame_ran" };
    fault ??= broken();
    ready.free();
    if (fault) return fault;
    return { outcome, detail, samples, elapsedMs: performance.now() - started, gpu };
  }

  /** One frame on the GPU's own clock, or the reason there is no answer. */
  async function gpuFrame(draw) {
    const timer = gl.getExtension("EXT_disjoint_timer_query_webgl2");
    if (!timer) return { reason: "timer_missing" };
    const query = gl.createQuery();
    try {
      gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      draw();
      gl.endQuery(timer.TIME_ELAPSED_EXT);
      gl.flush();
      for (let i = 0; i < 200; i++) {
        await later();
        if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
          // A disjoint event means the clock changed speed, so the number means nothing.
          if (gl.getParameter(timer.GPU_DISJOINT_EXT)) return { reason: "timer_disjoint" };
          return { nanoseconds: gl.getQueryParameter(query, gl.QUERY_RESULT) };
        }
      }
      return { reason: "timer_never_answered" };
    } finally {
      gl.deleteQuery(query);
    }
  }

  /** Lose the context, try to draw, restore it and draw again. */
  async function lose(job) {
    const control = gl?.getExtension("WEBGL_lose_context");
    if (!control) return stop("unsupported", "WEBGL_lose_context");
    events = [];
    const before = run(job);
    control.loseContext();
    const during = run(job);
    for (let i = 0; i < 100 && !events.includes("lost"); i++) await later();
    control.restoreContext();
    for (let i = 0; i < 1000 && !events.includes("restored"); i++) await later();
    return { outcome: "ran", detail: null, events, before, during, after: run(job) };
  }

  window.webglBench = { capabilities, run, time, lose };
})();
