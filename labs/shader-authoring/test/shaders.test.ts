import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorShader,
  bindingDiagnostics,
  packUniforms,
  sampleField,
  UNIFORM_LAYOUT,
  type HostBindings,
  type Uniforms,
} from "../src/shaders.ts";

const uniform: Uniforms = {
  width: 96,
  height: 64,
  phase: 0.25,
  gain: 0.5,
  colour: [1, 0.5, 0.25, 0.75],
};
const host: HostBindings = {
  width: 96,
  height: 64,
  frame: 3,
  uniformFrame: 3,
  bufferBytes: 32,
  layout: UNIFORM_LAYOUT.fields,
  previousFrame: null,
  readTexture: null,
  writeTexture: null,
  workgroup: null,
  dispatch: null,
};

for (const effect of ["gradient", "distance", "displacement", "feedback"] as const) {
  test("paired source, stage and adapter for " + effect, () => {
    const glsl = authorShader("glsl-es", effect);
    const wgsl = authorShader("wgsl", effect);
    assert.ok(glsl.status === "generated" && wgsl.status === "generated");
    assert.deepEqual(glsl.layout, wgsl.layout);
    assert.match(glsl.files["field.frag"] ?? "", /1\.0 - gl_FragCoord\.y/u);
    assert.match(wgsl.files["field.wgsl"] ?? "", /position\.xy \/ scene.viewport/u);
    for (const project of [glsl, wgsl]) {
      assert.deepEqual(
        project.maps.map(({ stage }) => stage),
        ["vertex", "fragment"],
      );
      assert.ok(
        project.maps.every(({ firstLine, lastLine }) => firstLine > 0 && lastLine >= firstLine),
      );
      assert.equal(project.evidence.executed, null);
    }
    assert.match(glsl.adapter.source, /uniformBlockBinding/u);
    assert.match(wgsl.adapter.source, /device.queue.writeBuffer/u);
  });
}

test("std140 and WGSL offsets share a finite little-endian fixture", () => {
  const packed = packUniforms(uniform);
  const view = new DataView(packed.buffer);
  assert.equal(packed.byteLength, 32);
  assert.deepEqual(
    [0, 4, 8, 12, 16, 20, 24, 28].map((offset) => view.getFloat32(offset, true)),
    [96, 64, 0.25, 0.5, 1, 0.5, 0.25, 0.75],
  );
  assert.throws(() => packUniforms({ ...uniform, width: 0 }), /invalid_scene_uniforms/u);
  assert.throws(
    () => packUniforms({ ...uniform, colour: [1, Infinity, 0, 1] }),
    /invalid_scene_uniforms/u,
  );
});

test("CPU oracle uses top-left fractional coordinates and keeps alpha independent of RGB", () => {
  assert.deepEqual(sampleField("gradient", uniform, 0.25, 0.75), [0.25, 0.125, 0.0625, 0.75]);
  assert.notDeepEqual(
    sampleField("gradient", uniform, 0.25, 0.25),
    sampleField("gradient", uniform, 0.25, 0.75),
  );
  assert.deepEqual(sampleField("distance", uniform, 0.25, 0.5), uniform.colour);
  assert.deepEqual(
    sampleField("feedback", uniform, 0.5, 0.5, [0, 0, 0, 1]),
    [0.5, 0.25, 0.125, 0.75],
  );
  assert.throws(() => sampleField("feedback", uniform, 0.5, 0.5), /previous_frame_required/u);
});

test("bad layouts, stale frames and resource aliases are diagnosed at the binding stage", () => {
  assert.deepEqual(bindingDiagnostics("gradient", host), []);
  const broken = bindingDiagnostics("feedback", {
    ...host,
    contextLost: true,
    width: 0,
    uniformFrame: 2,
    bufferBytes: 28,
    readTexture: "same",
    writeTexture: "same",
    previousFrame: 0,
    layout: [{ name: "colour", offset: 12 }],
  });
  assert.deepEqual(
    broken.map(({ code, stage }) => [code, stage]),
    [
      ["context_lost", "host"],
      ["viewport_budget", "host"],
      ["stale_uniforms", "host"],
      ["uniform_alignment", "host"],
      ["feedback_alias", "fragment"],
      ["feedback_order", "host"],
    ],
  );
  assert.deepEqual(
    bindingDiagnostics("feedback", {
      ...host,
      readTexture: "even",
      writeTexture: "odd",
      previousFrame: 2,
    }),
    [],
  );
});

test("compute is bounded by the buffer and dispatch dimensions, with a specific WebGL loss", () => {
  assert.deepEqual(authorShader("glsl-es", "compute"), {
    status: "blocked",
    loss: "webgl2_has_no_compute_stage",
  });
  const generated = authorShader("wgsl", "compute");
  assert.ok(generated.status === "generated");
  assert.equal(generated.maps[0]?.stage, "compute");
  assert.match(generated.files["field.wgsl"] ?? "", /index >= arrayLength/u);
  const compute = {
    ...host,
    workgroup: [8, 8, 1],
    dispatch: [12, 8, 1],
    storageBytes: 96 * 64 * 4,
  } as const;
  assert.deepEqual(bindingDiagnostics("compute", compute), []);
  assert.deepEqual(
    bindingDiagnostics("compute", { ...compute, workgroup: [32, 32, 1], storageBytes: 1 }),
    [
      { code: "storage_budget", stage: "compute" },
      { code: "dispatch_bounds", stage: "compute" },
    ],
  );
  assert.deepEqual(bindingDiagnostics("gradient", compute), [
    { code: "unexpected_compute", stage: "host" },
  ]);
});

test("bounded texture, sphere and volume retain layouts and distinct analytic behavior", () => {
  for (const effect of ["texture", "raymarch", "volume"] as const) {
    for (const target of ["glsl-es", "wgsl"] as const) {
      const artifact = authorShader(target, effect);
      assert.equal(artifact.status, "generated");
      assert.equal(artifact.stage, "fragment");
      assert.equal(artifact.maps.at(-1)?.effect, effect);
      assert.deepEqual(artifact.layout, UNIFORM_LAYOUT);
    }
    assert.deepEqual(bindingDiagnostics(effect, host), []);
    const center = sampleField(effect, uniform, 0.5, 0.5);
    assert.ok((center[0] ?? 0) > 0);
    assert.equal(center[3], 0.75);
    if (effect !== "texture") {
      assert.deepEqual(sampleField(effect, uniform, 0, 0), [0, 0, 0, 0.75]);
      assert.deepEqual(bindingDiagnostics(effect, { ...host, width: 512, height: 512 }), [
        { code: "field_evaluation_budget", stage: "fragment" },
      ]);
    }
  }
  assert.notDeepEqual(
    sampleField("texture", uniform, 0.5, 0.5),
    sampleField("texture", { ...uniform, phase: 0.5 }, 0.5, 0.5),
  );
  assert.equal(sampleField("raymarch", uniform, 0.5, 0.5)[0], uniform.gain);
  assert.ok(
    Math.abs(
      (sampleField("volume", uniform, 0.5, 0.5)[0] ?? NaN) -
        (1 - Math.exp(-0.5 * (4 / 3) * 0.8 ** 3)),
    ) < 1e-12,
  );
});
