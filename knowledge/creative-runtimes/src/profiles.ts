import { structuredDigest } from "../../../packages/contracts/src/index.ts";

export type Language =
  | "javascript"
  | "typescript"
  | "java"
  | "python"
  | "rust"
  | "cpp"
  | "glsl"
  | "wgsl"
  | "vex"
  | "supercollider"
  | "faust"
  | "r"
  | "julia";
export type Host = "browser" | "desktop" | "headless";
export type Output = "canvas" | "svg" | "png" | "gltf" | "blend" | "audio" | "wasm" | "data";
export type Effect =
  | "geometry"
  | "animation"
  | "interaction"
  | "spatial"
  | "shader"
  | "compute"
  | "plotter"
  | "scientific"
  | "sound"
  | "folds";
export type Device = "cpu" | "webgl2" | "webgpu" | "native-gpu" | "audio";
export type Stage = "documented" | "indexed" | "generated" | "built" | "executed" | "verified";

export interface TargetProfile {
  readonly id: string;
  readonly language: Language;
  readonly dialect: string;
  readonly framework: string;
  readonly version: string;
  readonly host: Host;
  readonly libraries: readonly string[];
  readonly device: Device;
  readonly outputs: readonly Output[];
  readonly effects: readonly Effect[];
  readonly source: string;
  readonly license: string;
  readonly offline: boolean;
  readonly editable: "high" | "medium" | "low";
  readonly portable: "high" | "medium" | "low";
  readonly setup: "high" | "medium" | "low";
  /** Proposed launch headroom, recorded separately from measurements. */
  readonly minMiB: number;
}

const graphics = ["geometry", "animation", "interaction"] as const;
function profile(
  id: string,
  language: Language,
  dialect: string,
  framework: string,
  version: string,
  host: Host,
  device: Device,
  outputs: readonly Output[],
  effects: readonly Effect[],
  source: string,
  license: string,
  minMiB: number,
  libraries: readonly string[] = [],
): TargetProfile {
  return {
    id,
    language,
    dialect,
    framework,
    version,
    host,
    libraries,
    device,
    outputs,
    effects,
    source,
    license,
    minMiB,
    offline: true,
    editable: language === "glsl" || language === "wgsl" ? "medium" : "high",
    portable: host === "browser" ? "high" : "medium",
    setup: libraries.length > 0 ? "medium" : "low",
  };
}

export const TARGET_CATALOGUE = {
  version: 1 as const,
  profiles: [
    profile(
      "canvas",
      "javascript",
      "es2023",
      "Canvas 2D",
      "canvas2d-v1",
      "browser",
      "cpu",
      ["canvas", "png"],
      graphics,
      "https://html.spec.whatwg.org/multipage/canvas.html",
      "host-dependent",
      128,
    ),
    profile(
      "p5",
      "javascript",
      "p5-instance",
      "p5.js",
      "1.11.13",
      "browser",
      "cpu",
      ["canvas", "png"],
      graphics,
      "https://p5js.org/reference/",
      "LGPL-2.1-only",
      192,
      ["p5.js"],
    ),
    profile(
      "typed-svg",
      "typescript",
      "ts6",
      "SVG DOM",
      "svg-1.1",
      "browser",
      "cpu",
      ["svg"],
      ["geometry", "plotter"],
      "https://www.w3.org/TR/SVG11/",
      "host-dependent",
      128,
    ),
    profile(
      "three",
      "javascript",
      "es-modules",
      "Three.js",
      "0.188.0",
      "browser",
      "webgl2",
      ["canvas", "gltf"],
      [...graphics, "spatial"],
      "https://threejs.org/manual/",
      "MIT",
      384,
      ["three"],
    ),
    profile(
      "processing",
      "java",
      "processing-java",
      "Processing",
      "4.4.10",
      "desktop",
      "native-gpu",
      ["png"],
      graphics,
      "https://processing.org/reference/",
      "LGPL-2.1-only",
      512,
      ["processing-core"],
    ),
    profile(
      "py5",
      "python",
      "py5-module",
      "py5",
      "0.10.8a0",
      "desktop",
      "native-gpu",
      ["png"],
      graphics,
      "https://py5coding.org/reference/",
      "LGPL-3.0-only",
      512,
      ["py5", "JVM"],
    ),
    profile(
      "numpy",
      "python",
      "python3",
      "NumPy",
      "2.3.0",
      "headless",
      "cpu",
      ["data"],
      ["scientific", "geometry"],
      "https://numpy.org/doc/stable/",
      "BSD-3-Clause",
      256,
      ["numpy"],
    ),
    profile(
      "wgpu-native",
      "rust",
      "rust2024",
      "wgpu",
      "27.0.1",
      "desktop",
      "native-gpu",
      ["png"],
      [...graphics, "compute", "spatial"],
      "https://wgpu.rs/",
      "MIT OR Apache-2.0",
      768,
      ["wgpu", "winit"],
    ),
    profile(
      "openframeworks",
      "cpp",
      "c++17",
      "openFrameworks",
      "0.12.0",
      "desktop",
      "native-gpu",
      ["png"],
      [...graphics, "spatial"],
      "https://openframeworks.cc/documentation/",
      "MIT",
      768,
      ["openFrameworks"],
    ),
    profile(
      "glsl-es",
      "glsl",
      "es-300",
      "WebGL 2",
      "es300-v1",
      "browser",
      "webgl2",
      ["canvas"],
      ["shader", "animation"],
      "https://registry.khronos.org/OpenGL/specs/es/3.0/GLSL_ES_Specification_3.00.pdf",
      "host-dependent",
      256,
    ),
    profile(
      "wgsl",
      "wgsl",
      "wgsl-v1",
      "WebGPU",
      "wgsl-v1",
      "browser",
      "webgpu",
      ["canvas"],
      ["shader", "compute", "animation"],
      "https://www.w3.org/TR/WGSL/",
      "host-dependent",
      384,
    ),
    profile(
      "blender-python",
      "python",
      "bpy",
      "Blender",
      "4.3",
      "headless",
      "cpu",
      ["blend", "gltf"],
      ["geometry", "spatial", "folds"],
      "https://docs.blender.org/api/4.3/",
      "GPL-3.0-or-later",
      1024,
      ["blender"],
    ),
    profile(
      "geometry-nodes",
      "python",
      "bpy-geometry-nodes",
      "Geometry Nodes",
      "4.3",
      "headless",
      "cpu",
      ["blend"],
      ["geometry", "spatial", "folds"],
      "https://docs.blender.org/manual/en/4.3/modeling/geometry_nodes/",
      "GPL-3.0-or-later",
      1024,
      ["blender"],
    ),
    profile(
      "vex",
      "vex",
      "point-wrangle",
      "Houdini",
      "20.5",
      "desktop",
      "cpu",
      ["data"],
      ["geometry", "spatial"],
      "https://www.sidefx.com/docs/houdini/vex/",
      "proprietary",
      1536,
      ["houdini"],
    ),
    profile(
      "supercollider",
      "supercollider",
      "sclang",
      "SuperCollider",
      "3.13",
      "desktop",
      "audio",
      ["audio"],
      ["sound", "interaction"],
      "https://doc.sccode.org/",
      "GPL-3.0-or-later",
      384,
      ["sclang", "scsynth"],
    ),
    profile(
      "faust",
      "faust",
      "faust-dsp",
      "Faust",
      "2.75",
      "desktop",
      "audio",
      ["audio", "wasm"],
      ["sound"],
      "https://faustdoc.grame.fr/",
      "GPL-2.0-or-later",
      256,
      ["faust"],
    ),
    profile(
      "ggplot2",
      "r",
      "r4",
      "ggplot2",
      "3.5.2",
      "headless",
      "cpu",
      ["svg", "png"],
      ["scientific", "plotter"],
      "https://ggplot2.tidyverse.org/",
      "MIT",
      512,
      ["R", "ggplot2"],
    ),
    profile(
      "makie",
      "julia",
      "julia1",
      "CairoMakie",
      "0.12",
      "headless",
      "cpu",
      ["svg", "png"],
      ["scientific", "geometry"],
      "https://docs.makie.org/",
      "MIT",
      768,
      ["Julia", "CairoMakie"],
    ),
    profile(
      "browser-wasm",
      "rust",
      "rust2024",
      "WebAssembly",
      "wasm32-v1",
      "browser",
      "cpu",
      ["wasm"],
      ["geometry", "scientific"],
      "https://webassembly.org/",
      "host-dependent",
      256,
      ["wasm toolchain"],
    ),
  ],
};

export interface Evidence {
  readonly profile: string;
  readonly profileVersion: string;
  readonly sourceDigest: string;
  readonly kind: "synthetic" | "observed";
  readonly indexed: boolean;
  readonly generated: boolean;
  readonly built: boolean;
  readonly executed: boolean;
  readonly independentlyVerified: boolean;
  readonly gpuClass: "hardware" | "software" | null;
  readonly measurements: {
    readonly workload: string;
    readonly latencyP95Ms: number | null;
    readonly fidelity: number | null;
  } | null;
}

export interface HostSnapshot {
  readonly id: string;
  readonly offline: boolean;
  readonly availableMiB: number | null;
  readonly hosts: readonly Host[];
  readonly devices: readonly Device[];
  readonly installed: readonly string[];
  /** An explicit inventory refines the older installed-profile claim. */
  readonly libraries?: readonly string[];
  readonly qualified: readonly string[];
  readonly licenseApproved: readonly string[];
  readonly evidence: readonly Evidence[];
}

export interface TargetRequest {
  readonly outputs: readonly Output[];
  readonly effects: readonly Effect[];
  readonly requiredLanguage: Language | null;
  readonly preferredLanguage: Language | null;
  readonly requiredHost: Host | null;
  readonly requireOffline: boolean;
  readonly minimumStage: Stage;
  readonly allowSynthetic: boolean;
  readonly workload: string;
  readonly maxLatencyP95Ms: number | null;
  readonly requiredGpuClass?: "hardware" | "software";
  readonly artifactDigest?: string;
  readonly minimumEditability?: TargetProfile["editable"];
  readonly minimumPortability?: TargetProfile["portable"];
}

const STAGES: Readonly<Record<Stage, number>> = {
  documented: 0,
  indexed: 1,
  generated: 2,
  built: 3,
  executed: 4,
  verified: 5,
};
const rank = { low: 0, medium: 1, high: 2 };

function reportedStage(evidence: Evidence | undefined, qualified: boolean): Stage {
  if (evidence === undefined) return "documented";
  if (!qualified || evidence.kind === "synthetic")
    return evidence.generated ? "generated" : evidence.indexed ? "indexed" : "documented";
  if (evidence.independentlyVerified && evidence.executed && evidence.built && evidence.generated)
    return "verified";
  if (evidence.executed && evidence.built && evidence.generated) return "executed";
  if (evidence.built && evidence.generated) return "built";
  if (evidence.generated) return "generated";
  return evidence.indexed ? "indexed" : "documented";
}

function usable(evidence: Evidence, profile: TargetProfile, synthetic: boolean): boolean {
  return (
    evidence.profile === profile.id &&
    evidence.profileVersion === profile.version &&
    /^sha256:[a-f0-9]{64}$/u.test(evidence.sourceDigest) &&
    (!evidence.independentlyVerified || evidence.executed) &&
    (!evidence.executed || evidence.built) &&
    (!evidence.built || evidence.generated) &&
    [null, "software", "hardware"].includes(evidence.gpuClass) &&
    (evidence.kind === "observed" || ((evidence.kind as unknown) === "synthetic" && synthetic))
  );
}

export function selectTarget(
  request: TargetRequest,
  host: HostSnapshot,
  catalogue: typeof TARGET_CATALOGUE = TARGET_CATALOGUE,
) {
  const minimum = STAGES[request.minimumStage];
  if (
    (catalogue.version as unknown) !== 1 ||
    request.outputs.length === 0 ||
    !Number.isInteger(minimum) ||
    (request.minimumEditability !== undefined &&
      !Object.hasOwn(rank, request.minimumEditability)) ||
    (request.minimumPortability !== undefined &&
      !Object.hasOwn(rank, request.minimumPortability)) ||
    (request.artifactDigest !== undefined &&
      !/^sha256:[a-f0-9]{64}$/u.test(request.artifactDigest)) ||
    (request.requiredGpuClass !== undefined &&
      !["hardware", "software"].includes(request.requiredGpuClass)) ||
    (request.maxLatencyP95Ms !== null &&
      (!Number.isFinite(request.maxLatencyP95Ms) || request.maxLatencyP95Ms <= 0)) ||
    new Set(catalogue.profiles.map(({ id }) => id)).size !== catalogue.profiles.length
  ) {
    throw new Error("invalid_target_request");
  }
  const rejected: { id: string; reasons: string[] }[] = [];
  const accepted = [];
  for (const profile of catalogue.profiles) {
    const reasons: string[] = [];
    if (
      !request.outputs.every((output) => profile.outputs.includes(output)) ||
      !request.effects.every((effect) => profile.effects.includes(effect))
    )
      reasons.push("unsupported_medium_or_effect");
    if (
      request.minimumEditability !== undefined &&
      rank[profile.editable] < rank[request.minimumEditability]
    )
      reasons.push("editability_required");
    if (
      request.minimumPortability !== undefined &&
      rank[profile.portable] < rank[request.minimumPortability]
    )
      reasons.push("portability_required");
    if (request.requiredLanguage !== null && profile.language !== request.requiredLanguage)
      reasons.push("language_required");
    if (request.requiredHost !== null && profile.host !== request.requiredHost)
      reasons.push("host_required");
    if ((request.requireOffline || host.offline) && !profile.offline)
      reasons.push("offline_required");
    if (!host.hosts.includes(profile.host)) reasons.push("host_unavailable");
    if (!host.devices.includes(profile.device)) reasons.push("device_unavailable");
    if (
      host.availableMiB !== null &&
      (!Number.isFinite(host.availableMiB) || host.availableMiB < profile.minMiB)
    )
      reasons.push("memory_insufficient");
    if (!host.installed.includes(profile.id)) reasons.push("runtime_unavailable");
    const libraries = host.libraries;
    if (
      libraries !== undefined &&
      !profile.libraries.every((library) => libraries.includes(library))
    )
      reasons.push("library_unavailable");
    if (!host.licenseApproved.includes(profile.id)) reasons.push("license_unapproved");
    if (host.availableMiB === null) reasons.push("memory_unknown");
    const qualified = host.qualified.includes(profile.id);
    if (minimum >= STAGES.built && !qualified) reasons.push("profile_unqualified");
    const records = host.evidence.filter(
      (evidence) =>
        usable(evidence, profile, request.allowSynthetic) &&
        (request.artifactDigest === undefined || request.artifactDigest === evidence.sourceDigest),
    );
    // A named workload can disambiguate distinct receipts for the same runtime.
    const matchedWorkload = records.filter(
      (record) => record.measurements?.workload === request.workload,
    );
    const considered = matchedWorkload.length > 0 ? matchedWorkload : records;
    const evidence = considered.length === 1 ? considered[0] : undefined;
    if (considered.length > 1) reasons.push("ambiguous_evidence");
    const stage = reportedStage(evidence, qualified);
    if (STAGES[stage] < minimum) reasons.push("evidence_missing");
    if (request.artifactDigest !== undefined && evidence === undefined)
      reasons.push("artifact_evidence_missing");
    const measurements = evidence?.measurements;
    const usesGpu = ["webgl2", "webgpu", "native-gpu"].includes(profile.device);
    const gpuClass =
      usesGpu && STAGES[stage] >= STAGES.executed ? (evidence?.gpuClass ?? null) : null;
    if (request.requiredGpuClass !== undefined && gpuClass !== request.requiredGpuClass)
      reasons.push("gpu_class_unverified");
    const measured =
      evidence?.kind === "observed" &&
      STAGES[stage] >= STAGES.executed &&
      measurements?.workload === request.workload &&
      (!usesGpu || gpuClass !== null)
        ? measurements
        : null;
    const latency = measured?.latencyP95Ms ?? null;
    const fidelity = stage === "verified" ? (measured?.fidelity ?? null) : null;
    const latencyP95Ms =
      latency !== null && Number.isFinite(latency) && latency > 0 ? latency : null;
    const visualFidelity =
      fidelity !== null && Number.isFinite(fidelity) && fidelity >= 0 && fidelity <= 1
        ? fidelity
        : null;
    if (
      request.maxLatencyP95Ms !== null &&
      (latencyP95Ms === null || latencyP95Ms > request.maxLatencyP95Ms)
    ) {
      reasons.push(latencyP95Ms === null ? "latency_unknown" : "latency_limit");
    }
    if (reasons.length > 0) rejected.push({ id: profile.id, reasons });
    else
      accepted.push({
        profile,
        stage,
        evidenceClass: evidence?.kind ?? null,
        measurements: {
          latencyP95Ms,
          fidelity: visualFidelity,
          gpuClass,
        },
        tradeOff: {
          requiredLibraries: profile.libraries,
          setup: profile.setup,
          license: profile.license,
        },
      });
  }
  const first = accepted[0];
  const comparable =
    first !== undefined &&
    accepted.every(
      (entry) =>
        entry.profile.device === first.profile.device &&
        entry.measurements.gpuClass === first.measurements.gpuClass &&
        entry.measurements.latencyP95Ms !== null,
    );
  const measuredFidelity =
    comparable && accepted.every((entry) => entry.measurements.fidelity !== null);
  accepted.sort((a, b) => {
    const preferred =
      Number(b.profile.language === request.preferredLanguage) -
      Number(a.profile.language === request.preferredLanguage);
    const practicality =
      rank[b.profile.editable] - rank[a.profile.editable] ||
      rank[b.profile.portable] - rank[a.profile.portable];
    if (preferred || practicality) return preferred || practicality;
    // A common comparison cohort keeps the ordering stable with incomplete evidence.
    if (comparable) {
      const latency = (a.measurements.latencyP95Ms ?? 0) - (b.measurements.latencyP95Ms ?? 0);
      const fidelity = measuredFidelity
        ? (b.measurements.fidelity ?? 0) - (a.measurements.fidelity ?? 0)
        : 0;
      if (latency || fidelity) return latency || fidelity;
    }
    return rank[a.profile.setup] - rank[b.profile.setup] || (a.profile.id < b.profile.id ? -1 : 1);
  });
  const fingerprint = structuredDigest("creative-target/v1/selection", {
    request,
    host,
    catalogue,
  });
  return {
    version: 1 as const,
    fingerprint,
    choice: accepted[0] ?? null,
    alternatives: accepted.slice(1, 4),
    rejected,
  };
}
