import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TARGET_CATALOGUE,
  selectTarget,
  type HostSnapshot,
  type TargetRequest,
  type Evidence,
} from "../src/profiles.ts";

const host: HostSnapshot = {
  id: "offline-classroom-fixture",
  offline: true,
  availableMiB: 4096,
  hosts: ["browser", "desktop", "headless"],
  devices: ["cpu", "webgl2", "webgpu", "native-gpu", "audio"],
  installed: TARGET_CATALOGUE.profiles.map(({ id }) => id),
  qualified: [],
  licenseApproved: TARGET_CATALOGUE.profiles
    .filter(({ license }) => license !== "proprietary")
    .map(({ id }) => id),
  evidence: [],
};
const request: TargetRequest = {
  outputs: ["canvas"],
  effects: ["geometry"],
  requiredLanguage: null,
  preferredLanguage: null,
  requiredHost: null,
  requireOffline: true,
  minimumStage: "documented",
  allowSynthetic: false,
  workload: "classroom-96",
  maxLatencyP95Ms: null,
};

type Fixture = readonly [string, Partial<TargetRequest>, readonly string[]];
const briefs: readonly Fixture[] = [
  [
    "plotter registration fan",
    { outputs: ["svg"], effects: ["plotter"], requiredHost: "browser" },
    ["typed-svg"],
  ],
  [
    "plotter contour legend",
    { outputs: ["svg"], effects: ["scientific", "plotter"], requiredLanguage: "r" },
    ["ggplot2"],
  ],
  [
    "plotter textile repeat",
    { outputs: ["svg"], effects: ["plotter"], preferredLanguage: "typescript" },
    ["typed-svg"],
  ],
  [
    "plotter field plate",
    { outputs: ["svg"], effects: ["scientific", "geometry"], requiredLanguage: "julia" },
    ["makie"],
  ],
  [
    "classroom Java pendulum",
    { outputs: ["png"], effects: ["animation"], requiredLanguage: "java" },
    ["processing"],
  ],
  [
    "classroom Python leaf",
    {
      outputs: ["png"],
      effects: ["geometry"],
      requiredLanguage: "python",
      requiredHost: "desktop",
    },
    ["py5"],
  ],
  [
    "classroom browser stamps",
    { requiredLanguage: "javascript", requiredHost: "browser" },
    ["canvas", "p5"],
  ],
  [
    "classroom headless orbit table",
    { outputs: ["data"], effects: ["geometry"], requiredLanguage: "python" },
    ["numpy"],
  ],
  [
    "web sculpture on orbit control",
    { outputs: ["canvas", "gltf"], effects: ["spatial", "interaction"] },
    ["three"],
  ],
  [
    "web sculpture glTF exchange",
    { outputs: ["gltf"], effects: ["geometry"], requiredHost: "browser" },
    ["three"],
  ],
  [
    "web sculpture signed coordinates",
    { outputs: ["wasm"], requiredLanguage: "rust", requiredHost: "browser" },
    ["browser-wasm"],
  ],
  [
    "web sculpture interactive stand",
    { effects: ["spatial", "animation"], requiredHost: "browser" },
    ["three"],
  ],
  [
    "installation native compute drifts",
    { outputs: ["png"], effects: ["compute", "animation"] },
    ["wgpu-native"],
  ],
  [
    "installation C++ attractor",
    { outputs: ["png"], effects: ["interaction"], requiredLanguage: "cpp" },
    ["openframeworks"],
  ],
  [
    "installation resting sheets",
    { outputs: ["png"], effects: ["spatial"], requiredHost: "desktop" },
    ["wgpu-native", "openframeworks"],
  ],
  [
    "installation interactive foyer",
    { outputs: ["png"], effects: ["spatial", "interaction"], preferredLanguage: "rust" },
    ["wgpu-native"],
  ],
  [
    "4D study fold snapshots",
    { outputs: ["blend"], effects: ["folds"], requiredHost: "headless" },
    ["blender-python", "geometry-nodes"],
  ],
  ["4D study slice exchange", { outputs: ["gltf"], effects: ["folds"] }, ["blender-python"]],
  [
    "4D study executable viewer",
    { effects: ["spatial", "interaction"], requiredHost: "browser" },
    ["three"],
  ],
  ["4D study field export", { outputs: ["wasm"], effects: ["scientific"] }, ["browser-wasm"]],
  [
    "scientific scalar sample table",
    { outputs: ["data"], effects: ["scientific"], requiredHost: "headless" },
    ["numpy"],
  ],
  [
    "scientific topographic vector",
    { outputs: ["svg"], effects: ["scientific", "geometry"] },
    ["makie"],
  ],
  [
    "scientific scatter legend",
    { outputs: ["png"], effects: ["scientific", "plotter"] },
    ["ggplot2"],
  ],
  [
    "scientific viewer browser kernel",
    { outputs: ["wasm"], effects: ["scientific", "geometry"] },
    ["browser-wasm"],
  ],
  [
    "soundscape interactive control",
    { outputs: ["audio"], effects: ["sound", "interaction"] },
    ["supercollider"],
  ],
  ["soundscape patch deployment", { outputs: ["audio", "wasm"], effects: ["sound"] }, ["faust"]],
  [
    "soundscape adjustable graph",
    { outputs: ["audio"], effects: ["sound"], requiredLanguage: "faust" },
    ["faust"],
  ],
  [
    "soundscape desktop scene cues",
    { outputs: ["audio"], effects: ["sound"], preferredLanguage: "supercollider" },
    ["supercollider"],
  ],
  [
    "shader WebGL tide",
    { effects: ["shader", "animation"], requiredLanguage: "glsl" },
    ["glsl-es"],
  ],
  ["shader computed distance field", { effects: ["shader", "compute"] }, ["wgsl"]],
  ["shader browser ink", { effects: ["shader"], preferredLanguage: "wgsl" }, ["wgsl"]],
  [
    "shader portable fullscreen ramp",
    { effects: ["shader"], requiredHost: "browser" },
    ["glsl-es", "wgsl"],
  ],
];

for (const [name, overrides, expected] of briefs) {
  test(name, () => {
    const profileRequest = { ...request, ...overrides };
    const selection = selectTarget(profileRequest, host);
    assert.ok(selection.choice && expected.includes(selection.choice.profile.id));
    const [base] = TARGET_CATALOGUE.profiles;
    assert.ok(base);
    const unavailable = { ...base, id: "unavailable-runtime", minMiB: 1 };
    const extended = selectTarget(profileRequest, host, {
      version: 1,
      profiles: [...TARGET_CATALOGUE.profiles, unavailable],
    });
    assert.equal(extended.choice?.profile.id, selection.choice.profile.id);
    assert.deepEqual(selectTarget(profileRequest, structuredClone(host)), selection);
  });
}

test("hard filters explain contradictory requirements and unsupported rights, devices, memory or offline", () => {
  const contradictory = selectTarget(
    { ...request, requiredLanguage: "java", requiredHost: "browser" },
    host,
  );
  assert.equal(contradictory.choice, null);
  const local = selectTarget(
    { ...request, effects: ["shader"] },
    { ...host, availableMiB: 64, devices: [], licenseApproved: [] },
  );
  assert.deepEqual(local.rejected.find(({ id }) => id === "wgsl")?.reasons, [
    "device_unavailable",
    "memory_insufficient",
    "license_unapproved",
  ]);
  const canvas = TARGET_CATALOGUE.profiles.find(({ id }) => id === "canvas");
  assert.ok(canvas);
  const onlineOnly = selectTarget(request, host, {
    version: 1,
    profiles: [{ ...canvas, offline: false }],
  });
  assert.equal(onlineOnly.choice, null);
  assert.deepEqual(onlineOnly.rejected[0]?.reasons, ["offline_required"]);
  assert.equal(selectTarget({ ...request, minimumStage: "built" }, host).choice, null);
  assert.equal(selectTarget(request, { ...host, availableMiB: null }).choice, null);
});

test("qualified receipts bound latency to one workload and synthetic data has no measured score", () => {
  const receipt: Evidence = {
    profile: "canvas",
    profileVersion: "canvas2d-v1",
    sourceDigest: "sha256:" + "a".repeat(64),
    kind: "observed",
    indexed: true,
    generated: true,
    built: true,
    executed: true,
    independentlyVerified: true,
    gpuClass: null,
    measurements: { workload: request.workload, latencyP95Ms: 16, fidelity: 0.97 },
  };
  const demanding: TargetRequest = { ...request, minimumStage: "verified", maxLatencyP95Ms: 17 };
  const qualified = { ...host, qualified: ["canvas"], evidence: [receipt] };
  assert.equal(selectTarget(demanding, qualified).choice?.stage, "verified");
  assert.equal(
    selectTarget({ ...demanding, workload: "different-sketch" }, qualified).choice,
    null,
  );
  assert.equal(selectTarget({ ...demanding, maxLatencyP95Ms: 15 }, qualified).choice, null);
  assert.equal(
    selectTarget(demanding, { ...qualified, evidence: [receipt, receipt] }).choice,
    null,
  );
  const synthetic = selectTarget(
    { ...request, minimumStage: "generated", allowSynthetic: true },
    { ...qualified, evidence: [{ ...receipt, kind: "synthetic" }] },
  );
  assert.ok(synthetic.choice);
  assert.equal(synthetic.choice.measurements.latencyP95Ms, null);
  assert.equal(synthetic.choice.evidenceClass, "synthetic");
  assert.equal(
    selectTarget(
      { ...request, minimumStage: "executed", allowSynthetic: true },
      {
        ...qualified,
        evidence: [{ ...receipt, kind: "synthetic" }],
      },
    ).choice,
    null,
  );
  assert.equal(
    selectTarget(
      { ...request, maxLatencyP95Ms: 16 },
      {
        ...qualified,
        qualified: [],
      },
    ).choice,
    null,
  );
});

test("selection requires the requested artifact, installed libraries and observed adapter class", () => {
  const sourceDigest = "sha256:" + "b".repeat(64);
  const visual = {
    ...request,
    requiredLanguage: "wgsl",
    effects: ["shader"] as const,
    requiredGpuClass: "hardware",
    artifactDigest: sourceDigest,
  } as const;
  const evidence: Evidence = {
    profile: "wgsl",
    profileVersion: "wgsl-v1",
    sourceDigest,
    kind: "observed",
    indexed: true,
    generated: true,
    built: true,
    executed: true,
    independentlyVerified: true,
    gpuClass: "hardware",
    measurements: null,
  };
  const machine = { ...host, qualified: ["wgsl"], evidence: [evidence] };
  assert.equal(selectTarget(visual, machine).choice?.measurements.gpuClass, "hardware");
  assert.equal(
    selectTarget(visual, { ...machine, evidence: [{ ...evidence, gpuClass: "software" }] }).choice,
    null,
  );
  assert.equal(
    selectTarget({ ...visual, artifactDigest: "sha256:" + "c".repeat(64) }, machine).choice,
    null,
  );
  const py5 = selectTarget(
    { ...request, outputs: ["png"], requiredHost: "desktop", requiredLanguage: "python" },
    {
      ...host,
      libraries: ["py5"],
    },
  );
  assert.equal(py5.choice, null);
  assert.ok(py5.rejected.find(({ id }) => id === "py5")?.reasons.includes("library_unavailable"));
});

test("equal routes use a stable identifier tie break", () => {
  const canvas = TARGET_CATALOGUE.profiles.find(({ id }) => id === "canvas");
  assert.ok(canvas);
  const profiles = [
    { ...canvas, id: "z-canvas" },
    { ...canvas, id: "a-canvas" },
  ];
  const available = {
    ...host,
    installed: profiles.map(({ id }) => id),
    licenseApproved: profiles.map(({ id }) => id),
  };
  assert.equal(
    selectTarget(request, available, { version: 1, profiles }).choice?.profile.id,
    "a-canvas",
  );
  assert.equal(
    selectTarget(request, available, { version: 1, profiles: [...profiles].reverse() }).choice
      ?.profile.id,
    "a-canvas",
  );
});

test("hard editability and portability requirements exclude attractive but incompatible targets", () => {
  const request = {
    outputs: ["canvas"] as const,
    effects: ["shader"] as const,
    requiredLanguage: null,
    preferredLanguage: "wgsl" as const,
    requiredHost: "browser" as const,
    requireOffline: true,
    minimumStage: "documented" as const,
    allowSynthetic: false,
    workload: "editable handwritten gallery shader",
    maxLatencyP95Ms: null,
    minimumEditability: "high" as const,
    minimumPortability: "high" as const,
  };
  const selection = selectTarget(request, host);
  assert.equal(selection.choice, null);
  assert.ok(
    selection.rejected.find(({ id }) => id === "wgsl")?.reasons.includes("editability_required"),
  );
  assert.ok(selectTarget({ ...request, minimumEditability: "medium" }, host).choice);
});

test("separately measured case receipts can coexist on the same runtime", () => {
  const receipt: Evidence = {
    profile: "canvas",
    profileVersion: "canvas2d-v1",
    sourceDigest: "sha256:" + "a".repeat(64),
    kind: "observed",
    indexed: true,
    generated: true,
    built: true,
    executed: true,
    independentlyVerified: true,
    gpuClass: null,
    measurements: { workload: request.workload, latencyP95Ms: 16, fidelity: 0.9 },
  };
  const extra = {
    ...receipt,
    sourceDigest: "sha256:" + "b".repeat(64),
    measurements: { workload: "other", latencyP95Ms: 1, fidelity: 0.95 },
  };
  const available = { ...host, qualified: ["canvas"], evidence: [receipt, extra] };
  assert.equal(
    selectTarget({ ...request, minimumStage: "verified" }, available).choice?.measurements
      .latencyP95Ms,
    16,
  );
  assert.equal(
    selectTarget({ ...request, minimumStage: "verified", workload: "other" }, available).choice
      ?.measurements.latencyP95Ms,
    1,
  );
});
