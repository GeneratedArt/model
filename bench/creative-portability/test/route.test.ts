import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TARGET_CATALOGUE,
  type Evidence,
  type HostSnapshot,
  type TargetRequest,
} from "../../../knowledge/creative-runtimes/src/profiles.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { compileProject } from "../../../packages/creative-compiler/src/compiler.ts";
import { routeCreativeWork, type CreativeWork } from "../src/route.ts";
import { PORT_FIXTURES } from "./fixtures.ts";

const profiles = TARGET_CATALOGUE.profiles.map(({ id }) => id);
const host: HostSnapshot = {
  id: "synthetic-authoring-matrix",
  offline: true,
  availableMiB: 4096,
  hosts: ["browser", "desktop", "headless"],
  devices: ["cpu", "native-gpu", "webgl2"],
  installed: profiles,
  qualified: ["canvas"],
  licenseApproved: profiles.filter((id) => id !== "vex"),
  evidence: [],
};
const request: TargetRequest = {
  outputs: ["canvas"],
  effects: ["geometry"],
  requiredLanguage: null,
  preferredLanguage: null,
  requiredHost: null,
  requireOffline: true,
  minimumStage: "generated",
  allowSynthetic: false,
  workload: "artist-test",
  maxLatencyP95Ms: null,
};
const sketch = { kind: "sketch", program: PORT_FIXTURES["moving-frame"] } as const;

test("routes editable procedural graphics across browser and desktop emitters", () => {
  const web = routeCreativeWork(sketch, request, host);
  assert.equal(web.choice?.profile.id, "canvas");
  assert.equal(web.choice.stage, "generated");
  assert.match(
    web.generated.find(({ id }) => id === "canvas")?.files["program.mjs"] ?? "",
    /drift/u,
  );
  for (const [language, id] of [
    ["java", "processing"],
    ["python", "py5"],
  ] as const) {
    const desktop = routeCreativeWork(
      sketch,
      { ...request, outputs: ["png"], requiredLanguage: language },
      host,
    );
    assert.equal(desktop.choice?.profile.id, id);
    assert.equal(desktop.choice.stage, "generated");
    assert.ok(desktop.generated[0]?.spans?.some(({ id }) => id === "drift"));
  }
  assert.ok(
    web.rejected.some(
      ({ id, reasons }) => id === "p5" && reasons.includes("host_adapter_required"),
    ),
  );
  const gltf = routeCreativeWork(sketch, { ...request, outputs: ["gltf"] }, host);
  assert.equal(gltf.choice, null);
  assert.ok(
    gltf.rejected.some(
      ({ id, reasons }) => id === "three" && reasons.includes("output_adapter_unavailable"),
    ),
  );
});

test("differentiates a static frame from portable animation", () => {
  const vector: TargetRequest = { ...request, outputs: ["svg"], requiredLanguage: "typescript" };
  assert.ok(
    routeCreativeWork(sketch, vector, host).rejected.some(({ reasons }) =>
      reasons.includes("choose_static_svg_frame"),
    ),
  );
  const framed = { ...sketch, frame: 17 };
  assert.ok(
    routeCreativeWork(framed, vector, host).rejected.some(({ reasons }) =>
      reasons.includes("loss_requires_approval"),
    ),
  );
  assert.equal(
    routeCreativeWork(framed, vector, host, { allowedLosses: ["static_frame_only"] }).choice
      ?.profile.id,
    "typed-svg",
  );
  const interactive = { ...vector, effects: ["interaction"] } as const;
  assert.equal(
    routeCreativeWork(framed, interactive, host, { allowedLosses: ["static_frame_only"] }).choice,
    null,
  );
});

test("retains handwritten edits in the original dialect and requires a fresh exact-bundle receipt", () => {
  const base = compileProject(sketch.program, { target: "canvas", revision: "canvas2d-v1" });
  assert.equal(base.status, "compiled");
  const programSource = base.files["program.mjs"];
  assert.ok(programSource);
  const files = {
    ...base.files,
    "program.mjs": "// handwritten studio note\n" + programSource,
  };
  const reviewed = routeCreativeWork(sketch, request, host);
  const reviewedProject = reviewed.generated.find(({ id }) => id === "canvas");
  assert.ok(reviewedProject);
  const evidence: Evidence = {
    profile: "canvas",
    profileVersion: reviewedProject.runtimeVersion,
    sourceDigest: reviewedProject.digest,
    kind: "observed",
    indexed: false,
    generated: true,
    built: true,
    executed: true,
    independentlyVerified: false,
    gpuClass: null,
    measurements: { workload: request.workload, latencyP95Ms: 16, fidelity: null },
  };
  const measured = { ...host, evidence: [evidence] };
  const execute = { ...request, minimumStage: "executed" } as const;
  assert.equal(routeCreativeWork(sketch, execute, measured).choice?.stage, "executed");
  const revision = { ...sketch, program: { ...sketch.program, background: "#112233" } };
  const edited = routeCreativeWork(revision, execute, measured, { edits: { base, files } });
  assert.equal(edited.choice, null);
  const updated = edited.generated.find(({ id }) => id === "canvas");
  assert.match(updated?.files["program.mjs"] ?? "", /handwritten studio note/u);
  assert.match(updated?.files["program.mjs"] ?? "", /#112233/u);
  assert.notEqual(updated?.digest, reviewedProject.digest);
  assert.ok(
    edited.rejected.some(
      ({ id, reasons }) => id === "p5" && reasons.includes("hand_code_requires_review"),
    ),
  );

  const conflict = {
    ...base.files,
    "program.mjs": (base.files["program.mjs"] ?? "").replace(sketch.program.background, "#ffffff"),
  };
  assert.ok(
    routeCreativeWork(revision, request, host, { edits: { base, files: conflict } }).rejected.some(
      ({ id, reasons }) => id === "canvas" && reasons.includes("hand_code_conflict"),
    ),
  );
  assert.throws(
    () =>
      routeCreativeWork(revision, request, host, {
        edits: { base, files: { ...files, "../intrusion": "" } },
      }),
    /invalid_hand_edit_base/u,
  );
});

test("delivers vector typography and parametric sculpture, reports unqualified installation and VEX sources", () => {
  const typography = routeCreativeWork(
    {
      kind: "typography",
      lines: [{ runs: [{ direction: "ltr", text: "AVE" }], size: 32, align: "center" }],
      layout: { width: 180, margin: 20, gap: 12, licensed: true },
    },
    { ...request, outputs: ["svg"], effects: ["plotter"], minimumPortability: "high" },
    host,
  );
  assert.equal(typography.choice?.profile.id, "typed-svg");
  assert.match(typography.generated[0]?.files["art.svg"] ?? "", /id="line-1"/u);
  assert.match(typography.generated[0]?.files["layout.json"] ?? "", /center/u);

  const sculpture = {
    kind: "sculpture",
    controls: {
      version: 1,
      form: "ring",
      count: 8,
      spacing: 0.6,
      scale: 0.4,
      time: 0,
      material: "metal",
    },
  } satisfies CreativeWork;
  const blend = routeCreativeWork(
    sculpture,
    { ...request, outputs: ["blend"], effects: ["spatial"] },
    host,
  );
  assert.equal(blend.choice?.profile.id, "blender-python");
  assert.ok(blend.alternatives.some(({ profile }) => profile.id === "geometry-nodes"));
  assert.match(
    blend.generated.find(({ id }) => id === "geometry-nodes")?.files["fixture.py"] ?? "",
    /GeometryNodeInstanceOnPoints/u,
  );

  const wrangle = routeCreativeWork(
    { ...sculpture, controls: { ...sculpture.controls, form: "terrain" } },
    { ...request, outputs: ["data"], requiredLanguage: "vex" },
    host,
  );
  assert.equal(wrangle.choice, null);
  assert.ok(wrangle.generated[0]?.requires.includes("licensed_houdini_point_wrangle_host"));

  const installation = routeCreativeWork(
    {
      kind: "installation",
      workload: {
        version: 1,
        seed: 11,
        count: 50,
        width: 320,
        height: 240,
        ticks: 120,
        fixedHz: 60,
      },
      events: [{ tick: 17, xPixels: 8, yPixels: 9 }],
    },
    { ...request, outputs: ["png"], effects: ["animation"], requiredHost: "desktop" },
    host,
  );
  assert.equal(installation.choice, null);
  assert.deepEqual(
    installation.generated.map(({ id }) => id),
    ["wgpu-native", "openframeworks"],
  );
  assert.equal(
    installation.generated[0]?.files["replay.json"],
    installation.generated[1]?.files["replay.json"],
  );
});

test("protected runtime edits require review before using the bundle", () => {
  const base = compileProject(sketch.program, { target: "canvas", revision: "canvas2d-v1" });
  assert.equal(base.status, "compiled");
  const result = routeCreativeWork(sketch, request, host, {
    edits: { base, files: { ...base.files, "kernel.mjs": "// handwritten kernel" } },
  });
  assert.equal(result.choice, null);
  assert.ok(
    result.rejected.some(
      ({ id, reasons }) => id === "canvas" && reasons.includes("hand_code_requires_review"),
    ),
  );
});

test("Three.js requires both reviewed module bytes and explicit circle approximation approval", () => {
  const sketchRequest = { ...request, effects: ["spatial"] } as const;
  const three = "export {};";
  const core = "// separate pinned core";
  const vendor = { source: three, digest: sha256(three) };
  const companion = { source: core, digest: sha256(core) };
  const reviewLibrary = (_target: string, version: string, digest: string) =>
    version === "three-0.188.0" && [vendor.digest, companion.digest].includes(digest);
  const options = { libraries: { three: vendor }, reviewLibrary };
  const typed = routeCreativeWork(sketch, sketchRequest, host, options);
  assert.equal(typed.choice, null);
  assert.ok(
    typed.rejected.some(
      ({ id, reasons }) => id === "three" && reasons.includes("host_adapter_required"),
    ),
  );

  const ready = routeCreativeWork(sketch, sketchRequest, host, {
    ...options,
    threeCore: companion,
  });
  assert.equal(ready.choice, null);
  assert.ok(
    ready.rejected.some(
      ({ id, reasons }) => id === "three" && reasons.includes("loss_requires_approval"),
    ),
  );
  const accepted = routeCreativeWork(sketch, sketchRequest, host, {
    ...options,
    threeCore: companion,
    allowedLosses: ["polygonal_circle_edges"],
  });
  assert.equal(accepted.choice?.profile.id, "three");
  assert.equal(
    accepted.generated.find(({ id }) => id === "three")?.files["vendor/three.core.js"],
    core,
  );
  assert.ok(
    routeCreativeWork(sketch, sketchRequest, host, {
      ...options,
      threeCore: { ...companion, source: "// changed core" },
    }).rejected.some(
      ({ id, reasons }) => id === "three" && reasons.includes("dependency_digest_mismatch"),
    ),
  );
});
