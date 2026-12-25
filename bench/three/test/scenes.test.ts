import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { compareRasters, judgeReplay, parseManifest } from "@generatedart/artwork-manifest";
import {
  BrowserLab,
  decodePng,
  SOFTWARE_WEBGPU_ARGS,
  sustainedGrowth,
} from "@generatedart/bench-browser";
import type { Raster } from "@generatedart/bench-browser";
import {
  compareLandmarks,
  compareSwatches,
  FAULTS,
  largestDifference,
  LEAKS,
  motionPose,
  runCycles,
  runNodeRenderer,
  runScene,
  SCENES,
  swatchColors,
  toScreen,
  transformsPose,
} from "../src/index.ts";
import type { Edit, FaultName, Landmark, SceneName, SceneRequest } from "../src/index.ts";

const fixture = (path: string) => readFileSync(new URL(`../fixtures/${path}`, import.meta.url));
const reference = (name: string) => decodePng(fixture(`references/${name}.png`));

describe("Three.js scenes", { concurrency: 3 }, async () => {
  const lab = await BrowserLab.launch();
  if (!(lab instanceof BrowserLab)) {
    it("draws in Chromium", (t) => {
      t.skip(`blocked: ${lab.reason}`);
    });
    return;
  }
  after(() => lab.close());
  const run = async (name: SceneName, request: SceneRequest = {}) => {
    const seen = await runScene(lab, name, request);
    if (seen.outcome === "unsupported") throw new Error(`unsupported: ${seen.reason}`);
    return seen;
  };
  const misses = (raster: Raster, landmarks: Landmark[], limit = 1) =>
    compareLandmarks(raster, landmarks).filter((l) => l.distance === null || l.distance > limit);

  it("nested transforms match the independent matrices and land within a pixel", async () => {
    const seen = await run("transforms");
    assert.deepEqual(seen.reasons, []);
    const pose = transformsPose(160, 120);
    for (const [name, matrix] of Object.entries(pose.world)) {
      assert.ok(largestDifference(matrix, seen.snapshot.world[name]!) < 1e-12, name);
    }
    assert.ok(largestDifference(pose.projection, seen.snapshot.camera.projection) < 1e-12);
    assert.ok(largestDifference(pose.worldToCamera, seen.snapshot.camera.worldToCamera) < 1e-12);
    assert.deepEqual(misses(seen.rasters.get(0)!, pose.landmarks), []);
  });

  it("two pixels per point doubles every position", async () => {
    const seen = await run("transforms", { devicePixelRatio: 2 });
    assert.deepEqual(seen.snapshot.drawingBuffer, [320, 240]);
    assert.deepEqual(seen.snapshot.cssSize, [160, 120]);
    const { landmarks } = transformsPose(320, 240);
    assert.deepEqual(misses(seen.rasters.get(0)!, landmarks), []);
  });

  it("follows a live resize", async () => {
    const seen = await run("transforms", { resizeTo: { width: 240, height: 120 } });
    assert.deepEqual(seen.snapshot.drawingBuffer, [240, 120]);
    assert.deepEqual(misses(seen.rasters.get(0)!, transformsPose(240, 120).landmarks), []);
  });

  it("motion is where elapsed time puts it", async () => {
    const seen = await run("motion");
    for (const [frame, raster] of seen.rasters) {
      assert.deepEqual(misses(raster, motionPose(160, 120, frame).landmarks), [], `frame ${frame}`);
    }
    assert.ok(misses(seen.rasters.get(45)!, motionPose(160, 120, 42).landmarks).length > 0);
  });

  for (const [constant, how, exposure] of [
    ["NoToneMapping", "none", 1],
    ["ReinhardToneMapping", "reinhard", 1.5],
    ["ACESFilmicToneMapping", "aces-filmic", 0.8],
  ] as const) {
    it(`colors match the model with ${constant}`, async () => {
      const seen = await run("swatches", {
        edits:
          how === "none"
            ? []
            : [
                { file: "stage.js", find: "THREE.NoToneMapping", replace: `THREE.${constant}` },
                {
                  file: "stage.js",
                  find: "toneMappingExposure = 1",
                  replace: `toneMappingExposure = ${exposure}`,
                },
              ],
      });
      assert.equal(seen.snapshot.outputColorSpace, "srgb");
      assert.equal(seen.snapshot.toneMappingExposure, exposure);
      const off = compareSwatches(seen.rasters.get(0)!, swatchColors(how, exposure));
      assert.deepEqual(
        off.filter((s) => s.delta > 1),
        [],
      );
    });
  }

  it("records the scene and marks telemetry it cannot get", async () => {
    const { snapshot, environment } = await run("swatches");
    assert.equal(snapshot.revision, "188");
    assert.equal(snapshot.objects.length, 9);
    assert.deepEqual(snapshot.objects[4], {
      name: "lit-white",
      vertices: 4,
      indices: 6,
      material: "MeshLambertMaterial",
    });
    assert.deepEqual(
      snapshot.textures.map((t) => t.colorSpace),
      ["srgb", ""],
    );
    assert.equal(snapshot.contextAttributes["antialias"], false);
    assert.equal(snapshot.gpuTimeMs.status, "unavailable");
    assert.equal(snapshot.gpuMemoryBytes.status, "unavailable");
    assert.notEqual(environment.adapterClass, "not-applicable");
  });

  const symptoms: Record<FaultName, (raster: Raster, reasons: string[]) => void> = {
    "wrong-transform-order": (raster, reasons) => {
      assert.deepEqual(reasons, []);
      // The origin of the turned node stays put. What hangs from it moves.
      const missed = misses(raster, transformsPose(160, 120).landmarks).map((l) => l.name);
      assert.ok(!missed.includes("arm-mark-0"));
      assert.equal(missed.length, 11);
    },
    "double-color-conversion": (raster, reasons) => {
      assert.deepEqual(reasons, []);
      const off = compareSwatches(raster, swatchColors()).filter((s) => s.delta > 1);
      assert.deepEqual(
        off.map((s) => s.name),
        ["color-texture"],
      );
      // The wrong value is exactly the encoded color encoded once more.
      const twice = toScreen([200 / 255, 100 / 255, 50 / 255]);
      assert.ok(off[0]!.seen.every((v, i) => Math.abs(v - twice[i]!) <= 1));
    },
    "missing-texture": (raster, reasons) => {
      assert.deepEqual(reasons, ["file_missing"]);
      const off = compareSwatches(raster, swatchColors()).filter((s) => s.delta > 1);
      assert.deepEqual(
        off.map((s) => s.name),
        ["color-texture"],
      );
    },
    "stale-resize": (raster) => {
      assert.equal(raster.width, 240);
      assert.equal(misses(raster, transformsPose(240, 120).landmarks).length, 12);
    },
  };
  for (const [name, fault] of Object.entries(FAULTS)) {
    it(`catches ${name}`, async () => {
      const seen = await run(fault.scene, fault.request);
      const raster = seen.rasters.get(0)!;
      symptoms[name as FaultName](raster, seen.reasons);
      const kept = reference(`fault-${name}`);
      assert.ok(compareRasters(kept.rgba, raster.rgba, 2).changedPixelRatio <= 0.01);
    });
  }

  for (const name of ["transforms", "swatches", "motion"] as const) {
    it(`${name}: repeats exactly and keeps its recorded promise`, async () => {
      const manifest = parseManifest(fixture(`manifests/${name}.json`).toString("utf8"));
      const references = new Map(
        SCENES[name].frames.map((f) => [f, reference(`${name}-${f}`)] as const),
      );
      const runs = [
        await run(name, { references, manifest }),
        await run(name, { references, manifest }),
        await run(name, { references, manifest }),
      ];
      for (const again of runs) assert.deepEqual(again.observation, runs[0]!.observation);
      assert.deepEqual(judgeReplay(manifest, runs[0]!.observation), {
        outcome: "pass",
        reasons: [],
      });
    });
  }

  it("reports a shader that Three.js cannot compile", async () => {
    const seen = await run("transforms", {
      edits: [
        {
          file: "scene.js",
          find: "new THREE.PointsMaterial({ color, size, sizeAttenuation: false })",
          replace: 'new THREE.ShaderMaterial({ fragmentShader: "void main() { broken }" })',
        },
      ],
    });
    assert.equal(seen.outcome, "failed");
    assert.deepEqual(seen.reasons, ["renderer_error"]);
  });
  it("ten load, resize, render and dispose cycles leave nothing behind", async () => {
    const readings = await runCycles(lab, 10);
    assert.deepEqual(sustainedGrowth(readings.map((r) => r.gl)), []);
    assert.deepEqual(sustainedGrowth(readings.map((r) => r.three)), []);
    // Zero textures would mean the census saw nothing at all.
    assert.ok(readings[9]!.gl["Texture"]! > 0);
  });
  for (const [line, kinds] of Object.entries(LEAKS)) {
    it(`a cycle without ${line} leaks ${kinds.join(", ")}`, async () => {
      const edits = [{ file: "scene.js", find: `  ${line}`, replace: "" }];
      const readings = await runCycles(lab, 10, edits);
      assert.deepEqual(sustainedGrowth(readings.map((r) => r.gl)), kinds);
    });
  }

  it("says so when the context is lost, instead of finding no leak and no fault", async () => {
    const lose = 'renderer.getContext().getExtension("WEBGL_lose_context").loseContext();';
    await assert.rejects(
      () => runCycles(lab, 10, [{ file: "scene.js", find: "  texture.dispose();", replace: lose }]),
      /context was lost/,
    );
    const seen = await run("motion", {
      edits: [{ file: "scene.js", find: "pose(0);", replace: `pose(0);\n${lose}` }],
    });
    assert.equal(seen.outcome, "failed");
    assert.ok(seen.reasons.includes("context_lost"));
  });
  it("missing marks break the promise although most of the canvas is the same", async () => {
    const against = async (name: "motion" | "transforms", edits: Edit[]) => {
      const manifest = parseManifest(fixture(`manifests/${name}.json`).toString("utf8"));
      const references = new Map(
        SCENES[name].frames.map((f) => [f, reference(`${name}-${f}`)] as const),
      );
      const seen = await run(name, { references, manifest, edits });
      return judgeReplay(manifest, seen.observation).reasons;
    };
    const blank = {
      file: "scene.js",
      find: "scene.add(bar);",
      replace: "scene.add(bar); bar.visible = false;",
    };
    assert.ok((await against("motion", [blank])).includes("outside_tolerance"));
    const one = {
      file: "scene.js",
      find: "  bar.add(mark);",
      replace: "  if (i === 0) bar.add(mark);",
    };
    assert.ok((await against("motion", [one])).includes("outside_tolerance"));
  });

  it("object ids are not mistaken for randomness in the work", async () => {
    assert.deepEqual((await run("transforms")).observation.externalInputs, []);
    const random = await run("transforms", {
      edits: [
        {
          file: "scene.js",
          find: "camera.position.set(2.2, 1.6, 4)",
          replace: "camera.position.set(2.2 + Math.random(), 1.6, 4)",
        },
      ],
    });
    assert.deepEqual(random.observation.externalInputs, ["math.random"]);
  });

  it("reports missing WebGL2 as unsupported", async () => {
    const none = await BrowserLab.launch({ args: ["--disable-3d-apis"] });
    assert.ok(none instanceof BrowserLab);
    try {
      assert.deepEqual(await runScene(none, "motion"), {
        outcome: "unsupported",
        reason: "webgl2_unavailable",
      });
    } finally {
      await none.close();
    }
  });

  it("the node renderer agrees except where it blends in linear light", async (t) => {
    const differs = (raster: Raster) =>
      compareSwatches(raster, swatchColors())
        .filter((s) => s.delta > 1)
        .map((s) => [s.name, s.seen]);
    // Half of white in linear light, then encoded.
    const expected = [["half-white", toScreen([0.5, 0.5, 0.5])]];
    const gl = await runNodeRenderer(lab, "webgl2");
    assert.ok(gl.outcome === "completed", JSON.stringify(gl));
    assert.deepEqual(differs(gl.raster), expected);
    for (const [line, reason] of [
      ['renderer.getContext().getExtension("WEBGL_lose_context").loseContext();', "context_lost"],
      ['console.error("THREE.WebGPURenderer: WebGPU Device Lost");', "renderer_error"],
    ] as const) {
      const find = "await renderer.init();";
      const bad = await runNodeRenderer(lab, "webgl2", [
        { file: "scene.js", find, replace: `${find}\n${line}` },
      ]);
      assert.ok(bad.outcome === "failed" && bad.reasons.includes(reason), JSON.stringify(bad));
    }

    const gpuLab = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
    assert.ok(gpuLab instanceof BrowserLab);
    try {
      const gpu = await runNodeRenderer(gpuLab, "webgpu");
      if (gpu.outcome === "unsupported" || gpu.outcome === "blocked") {
        t.skip(`${gpu.outcome}: ${gpu.reason}`);
        return;
      }
      assert.ok(gpu.outcome === "completed", JSON.stringify(gpu));
      assert.equal(gpu.backend, "webgpu");
      assert.deepEqual(differs(gpu.raster), expected);
    } finally {
      await gpuLab.close();
    }
  });
});
