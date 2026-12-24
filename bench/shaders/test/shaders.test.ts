import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { OpenOptions } from "@generatedart/bench-browser";
import { BrowserLab, probeWebGpu, SOFTWARE_WEBGPU_ARGS } from "@generatedart/bench-browser";
import {
  capabilityRow,
  compare,
  DEFAULTS,
  draw,
  estimatedBytes,
  gpuTime,
  judge,
  measuredOn,
  percentile,
  REFERENCE,
  shaderJob,
  sineHashSingle,
  ShaderLab,
  summarize,
  toHalf,
  toleranceFor,
} from "../src/index.ts";
import type { Capabilities, FieldSettings, JobResult, ShaderName } from "../src/index.ts";

const TOLERANCE = 2e-6;
/** Share of values further apart than 0.01, where 0.999 and 0.001 are neighbours. */
const scrambled = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  const far = Array.from(a, (v, i) => {
    const d = Math.abs(v - (b[i] ?? NaN));
    return !(Math.min(d, 1 - d) <= 0.01);
  });
  return far.filter(Boolean).length / far.length;
};

describe("CPU reference", () => {
  it("rounds to 16-bit floats", () => {
    const known: [number, number][] = [
      [1, 1],
      [2049, 2048],
      [2051, 2052],
      [0.1, 0.0999755859375],
      [2 ** -24, 2 ** -24],
      [2 ** -26, 0],
      [65519, 65504],
      [65520, Infinity],
      [-2049, -2048],
    ];
    for (const [value, half] of known) assert.equal(toHalf(value) + 0, half + 0, String(value));
  });
  it("allows for single precision at the size and scale in use", () => {
    const s = { ...DEFAULTS, width: 1920, height: 1080, scale: 50 };
    const f = Math.fround;
    // Rounding the position, as a shader must, is what moves the value.
    const rounded = draw((x, y) => {
      const [px, py] = [f(f((x + 0.5) / s.width) * s.scale), f(f((y + 0.5) / s.height) * s.scale)];
      const unit = { ...s, width: 1, height: 1, scale: 1 };
      return REFERENCE["value-noise"](px - 0.5, py - 0.5, unit);
    }, s);
    const seen = compare(
      rounded,
      draw(REFERENCE["value-noise"], s),
      toleranceFor("value-noise", s),
    );
    assert.equal(seen.beyond, 0);
    assert.ok(seen.largest > 2e-6, "a fixed limit that suits small pictures would fail here");
  });
  it("refuses a scale where the limit would accept anything", () => {
    for (const scale of [10_001, Infinity, NaN])
      assert.throws(() => toleranceFor("fbm", { ...DEFAULTS, scale }), RangeError);
  });
  it("shows that the sine hash depends on how exact sin() is", () => {
    const exact = sineHashSingle(DEFAULTS);
    const ulp = sineHashSingle(DEFAULTS, (v) => Math.fround(Math.sin(v)) * (1 + 2 ** -23));
    assert.equal(scrambled(ulp, exact), 0, "one unit in the last place is harmless");
    // The error that WGSL allows for sin() between -π and π.
    const allowed = sineHashSingle(DEFAULTS, (v) => Math.sin(v) + 2 ** -11);
    assert.equal(scrambled(allowed, exact), 1);
  });
  it("is defined for negative and huge coordinates and repeats", () => {
    const far = { ...DEFAULTS, scale: -1e6 };
    const field = draw(REFERENCE["value-noise"], far);
    assert.ok(field.every((v) => v >= 0 && v <= 1));
    assert.deepEqual(draw(REFERENCE["value-noise"], far), field);
  });
  it("changes with each of 32 seeds", () => {
    const pictures = Array.from({ length: 32 }, (_, seed) =>
      draw(REFERENCE.fbm, { ...DEFAULTS, seed: seed * 0x7ffffff }).join(),
    );
    assert.equal(new Set(pictures).size, 32);
  });
});

describe("timing and comparison", () => {
  it("uses values that were measured", () => {
    const samples = Array.from({ length: 20 }, (_, i) => 20 - i);
    assert.equal(percentile(samples, 0.5), 10);
    assert.equal(percentile(samples, 0.95), 19);
    assert.throws(() => percentile([], 0.5), RangeError);
  });
  it("never turns an unknown time into zero", () => {
    assert.deepEqual(gpuTime(null), { status: "unavailable", reason: "timer_missing" });
    assert.deepEqual(gpuTime(0), { status: "unavailable", reason: "below_clock_resolution" });
    assert.equal(summarize([1, 2, 3]).status, "unavailable");
    assert.deepEqual(summarize(new Array<number>(30).fill(0)), {
      status: "unavailable",
      reason: "below_clock_resolution",
    });
  });
  it("counts what is not a number apart from what is far away", () => {
    assert.deepEqual(compare([1, NaN, Infinity, 5], [1, 1, 1, 1], 0.5), {
      largest: 4,
      beyond: 0.25,
      nonFinite: 2,
    });
    assert.throws(() => compare([1], [1, 2], 0), RangeError);
  });
  it("adds up the storage a job asks for", () => {
    const job = shaderJob("gradient", { width: 10, height: 10 });
    job.textures = { u_image: { width: 4, height: 4, space: "linear", data: [] } };
    assert.equal(estimatedBytes(job), 10 * 10 * 16 + 4 * 4 * 4);
  });
  it("labels results by the adapter that made them", () => {
    const on = (...classes: ("hardware" | "software" | "unknown")[]) =>
      measuredOn(classes.map((adapterClass) => ({ webgl2: { adapterClass } as Capabilities })));
    assert.equal(on("software", "software").adapterClass, "software");
    assert.equal(on("hardware").adapterClass, "hardware");
    assert.ok(!on("hardware").notRun.some((n) => n.configuration === "hardware GPU"));
    assert.equal(on("hardware", "software").adapterClass, "unknown");
    assert.equal(on().adapterClass, "unknown");
  });

  it("refuses a fault edit that changes nothing", () => {
    assert.throws(() => shaderJob("fbm", {}, [{ find: "absent", replace: "" }]), /exactly once/);
  });
});

for (const [configuration, args] of [
  ["default options", []],
  ["software WebGPU options", [...SOFTWARE_WEBGPU_ARGS]],
] as const) {
  describe(`WebGL2 with ${configuration}`, async () => {
    const browser = await BrowserLab.launch({ args: [...args] });
    if (!(browser instanceof BrowserLab)) {
      it("runs shaders", (t) => {
        t.skip(`blocked: ${browser.reason}`);
      });
      return;
    }
    const lab = await ShaderLab.open(browser);
    after(async () => {
      await lab.close();
      await browser.close();
    });
    const capabilities = await lab.capabilities();
    if (!capabilities?.extensions.includes("EXT_color_buffer_float")) {
      it("runs shaders", (t) => {
        t.skip("unsupported: WebGL2 with float targets");
      });
      return;
    }
    const against = async (
      shader: ShaderName,
      reference: keyof typeof REFERENCE,
      settings: Partial<FieldSettings> = {},
    ) =>
      judge(
        await lab.runWebGl(shaderJob(shader, settings)),
        draw(REFERENCE[reference], { ...DEFAULTS, ...settings }),
        toleranceFor(reference, { ...DEFAULTS, ...settings }),
      );

    for (const name of ["gradient", "value-noise", "half-precision", "fbm"] as const) {
      it(`${name} matches the CPU at several sizes`, async () => {
        for (const [width, height] of [
          [32, 24],
          [48, 20],
          [7, 31],
          [1, 1],
        ] as const) {
          const seen = await against(name, name, { width, height });
          assert.equal(seen.outcome, "match", `${width}x${height} ${JSON.stringify(seen)}`);
        }
      });
    }
    it("noise at a large scale stays within the limit for that scale", async () => {
      for (const name of ["value-noise", "fbm"] as const) {
        const seen = await against(name, name, { width: 256, height: 144, scale: 50 });
        assert.equal(seen.outcome, "match", JSON.stringify(seen));
      }
    });
    it("value noise matches the CPU for 32 seeds", async () => {
      for (let seed = 0; seed < 32; seed++) {
        const seen = await against("value-noise", "value-noise", { seed: seed * 0x7ffffff });
        assert.equal(seen.outcome, "match", String(seed));
      }
    });

    it("the sine hash differs because of sin(), and not only because of rounding", async () => {
      const seen = await against("sine-hash", "sine-hash");
      assert.equal(seen.outcome, "numeric_drift");
      const run = await lab.runWebGl(shaderJob("sine-hash"));
      assert.ok(run.outcome === "ran");
      const red = run.values.filter((_, i) => i % 4 === 0);
      assert.ok(scrambled(red, sineHashSingle(DEFAULTS)) > 0.5);
    });
    it("16-bit rounding is visible once coordinates grow", async () => {
      const result = await lab.runWebGl(shaderJob("half-precision", { scale: 40.3 }));
      assert.ok(result.outcome === "ran");
      const [red, green] = [0, 1].map((c) => result.values.filter((_, i) => i % 4 === c));
      assert.ok(compare(green!, red!, 0.01).beyond > 0.5);
    });
    it("division by zero is reported as not finite", async () => {
      const job = shaderJob("divide", { width: 33 });
      const seen = judge(await lab.runWebGl(job), new Float64Array(33 * 24 * 4), 2);
      assert.equal(seen.outcome, "non_finite");
    });

    it("an optimization is accepted only if it gives the reference values", async () => {
      assert.equal((await against("fbm-fast", "fbm")).outcome, "match");
      const wrong = shaderJob("fbm-fast", {}, [{ find: "i < 4", replace: "i < 3" }]);
      const seen = judge(await lab.runWebGl(wrong), draw(REFERENCE.fbm, DEFAULTS), TOLERANCE);
      assert.equal(seen.outcome, "numeric_drift");
    });
    it("a stale resolution after a resize is caught", async () => {
      const job = shaderJob("value-noise", { width: 48, height: 24 });
      job.uniforms["u_resolution"] = { type: "vec2", value: [32, 24] };
      const expected = draw(REFERENCE["value-noise"], { ...DEFAULTS, width: 48 });
      assert.equal(judge(await lab.runWebGl(job), expected, TOLERANCE).outcome, "numeric_drift");
    });

    it("tells compile, link, uniform, texture and capability problems apart", async () => {
      const expectStop = async (
        job: ReturnType<typeof shaderJob>,
        outcome: JobResult["outcome"],
        detail: RegExp,
      ) => {
        const seen = await lab.runWebGl(job);
        assert.equal(seen.outcome, outcome, JSON.stringify(seen).slice(0, 200));
        assert.match(seen.detail ?? "", detail);
      };
      const typo = shaderJob("gradient", {}, [{ find: "uv.x * uv.y", replace: "uv.x * uw.y" }]);
      await expectStop(typo, "compile_error", /ERROR: 0:8:.*uw/s);
      const orphan = shaderJob("gradient", {}, [
        { find: "out vec4 color;", replace: "in vec2 v_never;\nout vec4 color;" },
        { find: "uv.x * uv.y", replace: "v_never.x" },
      ]);
      await expectStop(orphan, "link_error", /v_never/);
      const wrongType = shaderJob("value-noise");
      wrongType.uniforms["u_seed"] = { type: "float", value: 7 };
      await expectStop(wrongType, "uniform_error", /u_seed is not a float/);
      const unset = shaderJob("value-noise");
      delete unset.uniforms["u_scale"];
      await expectStop(unset, "uniform_error", /u_scale is not set/);
      const spelled = shaderJob("gradient");
      spelled.uniforms["u_scael"] = { type: "float", value: 1 };
      await expectStop(spelled, "uniform_error", /u_scael is not used/);
      await expectStop(shaderJob("texture"), "texture_error", /u_image/);
      const needy = shaderJob("gradient");
      needy.extensions = ["EXT_not_a_real_extension"];
      await expectStop(needy, "unsupported", /EXT_not_a_real_extension/);
      const huge = shaderJob("gradient", { width: capabilities.limits["textureSize"]! + 1 });
      await expectStop(huge, "unsupported", /texture size/);
      // None of that may disturb the next job.
      assert.equal((await against("gradient", "gradient")).outcome, "match");
    });

    it("decodes sRGB textures and leaves data textures alone", async () => {
      const texels = [0, 64, 128, 255, 10, 200, 90, 128];
      const read = async (space: "srgb" | "linear") => {
        const job = shaderJob("texture", { width: 2, height: 1 });
        job.textures = { u_image: { width: 2, height: 1, space, data: texels } };
        const seen = await lab.runWebGl(job);
        assert.ok(seen.outcome === "ran", JSON.stringify(seen));
        return seen.values;
      };
      const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      const plain = texels.map((v) => v / 255);
      assert.equal(compare(await read("linear"), plain, 1e-6).beyond, 0);
      const linear = plain.map((v, i) => (i % 4 === 3 ? v : decode(v)));
      // Hardware may decode with a table, so allow half a step of eight bits.
      assert.equal(compare(await read("srgb"), linear, 0.5 / 255).beyond, 0);
      assert.ok(compare(await read("srgb"), plain, 0.5 / 255).beyond > 0);
    });

    it("measures warm frames and labels them wall time", async () => {
      const seen = await lab.time(shaderJob("fbm", { width: 64, height: 64 }), {
        frames: 30,
        warmup: 5,
      });
      assert.ok("frameTime" in seen, JSON.stringify(seen));
      assert.equal(seen.outcome, "ran");
      assert.ok(
        seen.gpuTime.status === "unavailable" || seen.gpuTime.nanoseconds > 0,
        JSON.stringify(seen.gpuTime),
      );
      if (seen.frameTime.status === "measured") {
        assert.equal(seen.frameTime.clock, "wall");
        assert.equal(seen.frameTime.frames, 30);
        assert.ok(seen.frameTime.p95Ms >= seen.frameTime.p50Ms);
      }
    });
    for (const [when, fault, expected] of [
      [
        "the context is lost",
        'this.getExtension("WEBGL_lose_context").loseContext()',
        ["context_lost", null],
      ],
      ["a call fails", "this.enable(0)", ["gl_error", "1280"]],
    ] as const)
      it(`gives no frame times once ${when}`, async () => {
        const losing = `(() => {
        const proto = WebGL2RenderingContext.prototype, real = proto.drawArrays;
        let draws = 0;
        proto.drawArrays = function (...a) {
          if (++draws === 25) ${fault};
          return real.apply(this, a);
        };
      })();`;
        const wrapped = {
          open: (o: OpenOptions) =>
            browser.open({ ...o, headScript: losing + (o.headScript ?? "") }),
        } as unknown as BrowserLab;
        const doomed = await ShaderLab.open(wrapped);
        try {
          const seen = await doomed.time(shaderJob("fbm", { width: 64, height: 64 }));
          assert.deepEqual(seen, { outcome: expected[0], detail: expected[1] });
        } finally {
          await doomed.close();
        }
      });
    it("gives no frame times when the context goes during the GPU timing", async (t) => {
      if (!capabilities.extensions.includes("EXT_disjoint_timer_query_webgl2")) {
        t.skip("unsupported: no GPU timer");
        return;
      }
      for (const restore of ["", "setTimeout(() => control.restoreContext(), 5);"]) {
        const losing = `(() => {
          const proto = WebGL2RenderingContext.prototype, real = proto.beginQuery;
          proto.beginQuery = function (...a) {
            const control = this.getExtension("WEBGL_lose_context");
            control.loseContext(); ${restore}
            return real.apply(this, a);
          };
        })();`;
        const wrapped = {
          open: (o: OpenOptions) =>
            browser.open({ ...o, headScript: losing + (o.headScript ?? "") }),
        } as unknown as BrowserLab;
        const doomed = await ShaderLab.open(wrapped);
        try {
          const seen = await doomed.time(shaderJob("fbm", { width: 64, height: 64 }));
          assert.deepEqual(seen, { outcome: "context_lost", detail: null });
        } finally {
          await doomed.close();
        }
      }
    });
    it("refuses work that will not fit the budget", async () => {
      const job = shaderJob("heavy", { width: 512, height: 512 });
      job.uniforms["u_steps"] = { type: "int", value: 50_000 };
      const seen = await lab.time(job, { budgetMs: 1_000 });
      assert.equal(seen.outcome, "over_budget");
      assert.match(seen.detail ?? "", /before the first full frame/);
      assert.ok("elapsedMs" in seen && seen.elapsedMs < 2_000);
      assert.ok("frameTime" in seen && seen.frameTime.status === "unavailable");
    });
    it("stops between frames when the budget runs out", async () => {
      const job = shaderJob("fbm", { width: 128, height: 128 });
      const seen = await lab.time(job, { frames: 1_000_000, budgetMs: 200 });
      assert.equal(seen.outcome, "over_budget");
      assert.match(seen.detail ?? "", /between frames/);
      assert.ok("elapsedMs" in seen && seen.elapsedMs < 1_500);
    });

    it("survives a lost context with the same picture", async (t) => {
      const seen = await lab.lose(shaderJob("value-noise"), "webgl");
      if ("outcome" in seen && seen.outcome === "unsupported") {
        t.skip(`unsupported: ${String(seen.detail)}`);
        return;
      }
      assert.ok("events" in seen, JSON.stringify(seen));
      assert.deepEqual(seen.events, ["lost", "restored"]);
      assert.equal(seen.during?.outcome, "context_lost");
      assert.equal(seen.before.outcome, "ran");
      assert.deepEqual(seen.after, seen.before);
    });
    it("frees every object, and a job that does not is seen", async () => {
      const start = await lab.census();
      for (let i = 0; i < 5; i++) await lab.runWebGl(shaderJob("fbm"));
      await lab.runWebGl(shaderJob("gradient", {}, [{ find: "uv.x * uv.y", replace: "oops" }]));
      assert.deepEqual(await lab.census(), start);
      await lab.runWebGl({ ...shaderJob("fbm"), keepObjects: true });
      const leaked = await lab.census();
      assert.deepEqual(
        Object.keys(leaked).filter((kind) => leaked[kind]! > start[kind]!),
        ["Framebuffer", "Program", "Shader", "Texture", "VertexArray"],
      );
    });
  });
}

describe("WebGPU (experimental)", async () => {
  const browser = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
  const probe = browser instanceof BrowserLab ? await probeWebGpu(browser) : null;
  if (!(browser instanceof BrowserLab) || probe?.outcome !== "available") {
    if (browser instanceof BrowserLab) await browser.close();
    it("runs shaders", (t) => {
      t.skip(`${probe?.outcome ?? "blocked"}: ${probe?.reason ?? "no browser"}`);
    });
    return;
  }
  const lab = await ShaderLab.open(browser);
  after(async () => {
    await lab.close();
    await browser.close();
  });

  it("agrees with the CPU and with WebGL2 where the arithmetic is portable", async () => {
    for (const name of ["gradient", "value-noise"] as const) {
      const job = shaderJob(name, { width: 48, height: 20 });
      const gpu = await lab.runWebGpu(job);
      const expected = draw(REFERENCE[name], { ...DEFAULTS, width: 48, height: 20 });
      assert.equal(judge(gpu, expected, TOLERANCE).outcome, "match");
      const gl = await lab.runWebGl(job);
      assert.ok(gl.outcome === "ran");
      assert.equal(judge(gpu, gl.values, TOLERANCE).outcome, "match");
    }
  });
  it("reports the sine hash as drift too", async () => {
    const seen = await lab.runWebGpu(shaderJob("sine-hash"));
    assert.equal(
      judge(seen, draw(REFERENCE["sine-hash"], DEFAULTS), TOLERANCE).outcome,
      "numeric_drift",
    );
  });
  it("reports compile errors with their line and missing WGSL as unsupported", async () => {
    const job = shaderJob("gradient");
    const seen = await lab.runWebGpu({ ...job, wgsl: job.wgsl!.replace("uv.x * uv.y", "uw.y") });
    assert.equal(seen.outcome, "compile_error");
    assert.match(seen.detail ?? "", /^6:\d+ .*uw/);
    assert.equal((await lab.runWebGpu(shaderJob("fbm"))).outcome, "unsupported");
  });
  it("reports a uniform that is missing, misspelled, unused or of the wrong type", async () => {
    const job = shaderJob("value-noise");
    const { u_scale: scale, ...rest } = job.uniforms;
    for (const [uniforms, detail] of [
      [rest, "u_scale is not set"],
      [{ ...rest, u_sacle: scale! }, "u_sacle is not used"],
      [{ ...rest, u_scale: { type: "int", value: 6 } as const }, "u_scale is not a int"],
    ] as const)
      assert.deepEqual(await lab.runWebGpu({ ...job, uniforms }), {
        outcome: "uniform_error",
        detail,
      });
    for (const name of ["gradient", "value-noise"] as const) {
      const unsized = shaderJob(name);
      delete unsized.uniforms["u_resolution"];
      assert.deepEqual(await lab.runWebGpu(unsized), {
        outcome: "uniform_error",
        detail: "u_resolution is not set",
      });
    }
    const plain = shaderJob("gradient");
    plain.uniforms["u_seed"] = { type: "uint", value: 1 };
    assert.equal((await lab.runWebGpu(plain)).outcome, "uniform_error");
  });
  it("gets a new device after losing one", async () => {
    const seen = await lab.lose(shaderJob("value-noise"), "webgpu");
    assert.ok("events" in seen, JSON.stringify(seen));
    assert.deepEqual(seen.events, ["lost", "destroyed"]);
    const [before, after] = [seen.before, seen.after];
    assert.ok(before.outcome === "ran" && after.outcome === "ran");
    assert.deepEqual(after.values, before.values);
  });
});

describe("fallback", () => {
  it("ends at the CPU reference when nothing else is offered", async (t) => {
    const browser = await BrowserLab.launch({ args: ["--disable-3d-apis"] });
    if (!(browser instanceof BrowserLab)) {
      t.skip(`blocked: ${browser.reason}`);
      return;
    }
    try {
      const row = await capabilityRow(browser, "3D APIs disabled");
      assert.deepEqual(row.webgl2, { outcome: "unsupported", reason: "webgl2_unavailable" });
      assert.equal(row.webgpu.outcome, "unsupported");
      assert.deepEqual(row.fallback, ["cpu-reference"]);
      const lab = await ShaderLab.open(browser);
      const job = shaderJob("value-noise");
      assert.deepEqual(await lab.runWebGl(job), { outcome: "unsupported", detail: "webgl2" });
      assert.equal((await lab.runWebGpu(job)).outcome, "unsupported");
      assert.equal((await lab.time(job)).outcome, "unsupported");
      await lab.close();
    } finally {
      await browser.close();
    }
  });
});
