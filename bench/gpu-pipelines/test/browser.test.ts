import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserLab, SOFTWARE_WEBGPU_ARGS } from "../../browser/src/index.ts";
import { inspectDevice, inspectVertex } from "../src/browser.ts";
import { inspectField } from "../src/fields.ts";
import { ShaderLab } from "../../shaders/src/lab.ts";
import { repairShaderFixture } from "../../shaders/src/repair.ts";
import { geometry, inspectPixels, inspectP5Auxiliary, pixelStyles } from "../../p5/src/pixels.ts";
import { p5Noise, p5Random } from "../../p5/src/streams.ts";
import { measureInstances } from "../../three/src/instances.ts";

test("Chromium sandbox override is refused before launch", async () => {
  assert.deepEqual(await BrowserLab.launch({ args: ["--no-sandbox"] }), {
    outcome: "blocked",
    reason: "chromium_sandbox_override",
  });
});

test(
  "original browser readback agrees with independent CPU references",
  {
    skip:
      process.env["GART_RUN_RENDER_MATRIX"] === "1"
        ? false
        : "opt-in sandboxed Chromium fixture lane",
  },
  async (t) => {
    const browser = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
    assert.ok(!("outcome" in browser), JSON.stringify(browser));
    t.after(() => browser.close());
    for (const name of ["blur", "feedback", "particles", "reduction"] as const) {
      await t.test(name, async (sub) => {
        const result = await inspectDevice(browser, name, 11, 7, 17);
        if (result.status === "unavailable" && (name === "particles" || name === "reduction")) {
          sub.skip(result.reason ?? "WebGPU unavailable");
          return;
        }
        assert.equal(result.status, "ran", JSON.stringify(result));
        assert.equal(result.divergence, null);
        assert.equal(result.physicalGpuQualified, false);
        assert.deepEqual(result.liveInputs, []);
      });
    }
    await t.test(
      "same image passes on WebGL2 and WebGPU at edge and partial-group extents",
      async (sub) => {
        for (const [width, height] of [
          [11, 7],
          [1, 1],
        ] as const) {
          for (const name of ["blur", "feedback"] as const) {
            const gl = await inspectDevice(browser, name, width, height, 17, undefined, "webgl2");
            const gpu = await inspectDevice(browser, name, width, height, 17, undefined, "webgpu");
            if (gpu.status === "unavailable") {
              sub.skip(gpu.reason ?? "WebGPU unavailable");
              return;
            }
            assert.equal(gl.status, "ran", JSON.stringify(gl));
            assert.equal(gpu.status, "ran", JSON.stringify(gpu));
            assert.equal(gl.divergence, null);
            assert.equal(gpu.divergence, null);
            assert.deepEqual(gl.comparison.passes, gpu.comparison.passes);
            assert.deepEqual(gpu.liveInputs, []);
          }
        }
      },
    );
    await t.test(
      "generated field modules compile and match independent linear RGBA samples",
      async (sub) => {
        for (const effect of ["texture", "raymarch", "volume"] as const) {
          for (const target of ["glsl-es", "wgsl"] as const) {
            await sub.test(`${target} ${effect}`, async (item) => {
              const observed = await inspectField(browser, effect, target);
              if (observed.status === "unavailable") {
                item.skip(observed.reason);
                return;
              }
              assert.equal(observed.status, "ran", JSON.stringify(observed));
              assert.equal(observed.outside, 0, JSON.stringify(observed));
              assert.deepEqual(observed.external, []);
            });
          }
        }
      },
    );
    await t.test(
      "compiler errors and a compiling visual fault require fresh repair readback",
      async (sub) => {
        const shaders = await ShaderLab.open(browser);
        sub.after(() => shaders.close());
        for (const name of [
          "glsl-compile-typo",
          "wgsl-compile-typo",
          "glsl-dropped-octave",
        ] as const) {
          await sub.test(name, async (item) => {
            const result = await repairShaderFixture(shaders, name);
            if (result.before.outcome === "unsupported" && name === "wgsl-compile-typo") {
              item.skip(result.before.detail ?? "WebGPU unavailable");
              return;
            }
            assert.equal(result.status, "verified", JSON.stringify(result));
            assert.equal(result.after.outcome, "match");
          });
        }
      },
    );
    await t.test("vertex displacement and instancing on WebGPU", async (sub) => {
      const vertex = await inspectVertex(browser);
      if (vertex.status === "unavailable") {
        sub.skip(vertex.reason);
        return;
      }
      assert.equal(vertex.status, "ran", JSON.stringify(vertex));
      assert.ok(
        vertex.marks.every(({ match }) => match),
        JSON.stringify(vertex),
      );
      assert.deepEqual(vertex.external, []);
    });
    for (const backend of pixelStyles) {
      await t.test(backend, async () => {
        for (const dpr of [1, 2] as const) {
          const a = await inspectPixels(browser, backend, dpr),
            b = await inspectPixels(browser, backend, dpr);
          assert.equal(a.actual, a.expected, JSON.stringify(a));
          assert.equal(b.actual, a.actual);
          assert.deepEqual(a.errors, []);
          assert.deepEqual(a.inputs, []);
          if (backend === "svg") assert.deepEqual(a.geometry, geometry());
          if (backend === "p5") {
            assert.ok(a.facts);
            assert.equal(a.facts.random, p5Random(77)());
            assert.ok(Math.abs((a.facts.noise ?? Infinity) - p5Noise(13)(1.25)) < 1e-12);
          }
        }
      });
    }
    await t.test(
      "p5 generated alpha image, synthetic two-touch cancellation and WebGL orientation",
      async () => {
        const observed = await inspectP5Auxiliary(browser);
        assert.deepEqual(observed.traces, [
          ["touchstart", 2, false],
          ["touchcancel", 0, false],
        ]);
        assert.ok(
          observed.alpha
            .slice(0, 4)
            .every((n, i) => Math.abs(n - ([80, 160, 40, 128][i] ?? 0)) <= 1),
        );
        assert.deepEqual(observed.alpha.slice(4), [0, 0, 0, 0]);
        assert.deepEqual(observed.mark, [240, 100, 80, 255]);
        assert.deepEqual(observed.control, [12, 21, 32, 255]);
        assert.deepEqual(observed.inputs, []);
        assert.deepEqual(observed.errors, []);
      },
    );
    await t.test("wrong stride and instance transform are detected", async () => {
      const pixels = await inspectPixels(browser, "p5", 2, "stride");
      assert.notEqual(pixels.actual, pixels.expected);
      const good = await measureInstances(browser);
      assert.ok(
        good.points.every(({ match }) => match),
        JSON.stringify(good),
      );
      assert.equal(good.drawCalls, 1);
      assert.equal(good.triangles, 6);
      assert.deepEqual(
        (await measureInstances(browser, true)).points
          .filter(({ match }) => !match)
          .map(({ id }) => id),
        ["amber"],
      );
    });
  },
);
