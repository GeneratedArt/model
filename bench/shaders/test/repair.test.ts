import assert from "node:assert/strict";
import { test } from "node:test";
import { compilerLines, repairShaderFixture } from "../src/repair.ts";
import { compare, draw, REFERENCE } from "../src/reference.ts";
import { DEFAULTS, isFixtureSource, shaderJob, type ShaderName } from "../src/shaders.ts";

test("the browser fixture scope excludes arbitrary stages and source paths", () => {
  assert.throws(() => shaderJob("../index" as ShaderName), /unknown_shader_fixture/u);
  const gradient = shaderJob("gradient");
  assert.equal(isFixtureSource(gradient, "webgl"), true);
  assert.equal(isFixtureSource(gradient, "webgpu"), true);
  assert.equal(isFixtureSource({ ...gradient, vertex: "void main() {}" }, "webgl"), false);
  assert.equal(isFixtureSource({ ...gradient, fragment: gradient.fragment + " " }, "webgl"), false);
  assert.ok(gradient.wgsl);
  assert.equal(isFixtureSource({ ...gradient, wgsl: gradient.wgsl + " " }, "webgpu"), false);
});

test("synthetic repair evidence cannot pass with a fresh compile result that still drifts", async () => {
  const values = [...draw(REFERENCE.gradient, DEFAULTS)];
  const visited = [];
  const outcome = await repairShaderFixture(
    {
      runWebGpu() {
        assert.fail("wrong API");
      },
      runWebGl(job) {
        visited.push(job.fragment);
        if (job.fragment.includes("uw.y"))
          return Promise.resolve({ outcome: "compile_error", detail: "ERROR: 0:8: missing uw" });
        return Promise.resolve({ outcome: "ran", detail: null, values: values.map(() => 0) });
      },
    },
    "glsl-compile-typo",
  );
  assert.equal(visited.length, 2);
  assert.equal(outcome.status, "repair_failed");
  assert.equal(outcome.patch.line, 8);
  assert.notEqual(outcome.patch.beforeSha256, outcome.patch.afterSha256);
  assert.equal(outcome.after.outcome, "numeric_drift");
});

test("synthetic repairs stop when the claimed break was never reproduced", async () => {
  const outcome = await repairShaderFixture(
    {
      runWebGpu() {
        assert.fail("wrong API");
      },
      runWebGl() {
        return Promise.resolve({ outcome: "unsupported", detail: "device unavailable" });
      },
    },
    "glsl-compile-typo",
  );
  assert.equal(outcome.status, "fault_not_reproduced");
  assert.equal(outcome.after, null);
  assert.throws(() => compare([1], [0], NaN), /invalid picture tolerance/u);
  assert.equal(compare([Infinity], [0], 0).nonFinite, 1);
});

test("compiler evidence from the wrong line withholds the built-in edit", async () => {
  let calls = 0;
  const outcome = await repairShaderFixture(
    {
      runWebGpu() {
        assert.fail("wrong API");
      },
      runWebGl() {
        calls++;
        return Promise.resolve({ outcome: "compile_error", detail: "ERROR: 0:2: different fault" });
      },
    },
    "glsl-compile-typo",
  );
  assert.equal(calls, 1);
  assert.equal(outcome.status, "diagnostic_outside_patch");
  assert.equal(outcome.after, null);
  assert.deepEqual(compilerLines("webgpu", "8:3 unknown token\n700:1 out of range", 20), [8]);
  assert.deepEqual(compilerLines("webgl", "ERROR: 1:8: other shader source", 20), []);
});
