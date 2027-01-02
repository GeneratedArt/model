import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  compileProject,
  reconcileSource,
  TARGETS,
  type Compiled,
} from "../../../packages/creative-compiler/src/compiler.ts";
import type { VisualProgram } from "../../../packages/visual-program/src/program.ts";
import {
  selectTarget,
  TARGET_CATALOGUE,
  type Evidence,
  type HostSnapshot,
  type Output,
  type TargetRequest,
} from "../../../knowledge/creative-runtimes/src/profiles.ts";
import { emitDesktop } from "../../../labs/processing-targets/src/emit.ts";
import { emitScene, type Controls } from "../../../labs/procedural-authoring/src/scene.ts";
import {
  nativeProjects,
  type Input,
  type Workload,
} from "../../native-creative-targets/src/workload.ts";
import { composeType } from "../../vector-output/src/type.ts";

type BrowserProfile = Parameters<typeof compileProject>[1];
type Vendor = NonNullable<BrowserProfile["library"]>;
type Project = {
  readonly files: Readonly<Record<string, string>>;
  readonly entrypoint: string;
  readonly outputs: readonly Output[];
  readonly losses: readonly string[];
  readonly requires: readonly string[];
  readonly spans?: readonly { readonly id: string; readonly line: number }[];
  readonly compilerDigest?: string;
};

export type CreativeWork =
  | { readonly kind: "sketch"; readonly program: VisualProgram; readonly frame?: number }
  | {
      readonly kind: "typography";
      readonly lines: Parameters<typeof composeType>[0];
      readonly layout: Parameters<typeof composeType>[1];
    }
  | { readonly kind: "sculpture"; readonly controls: Controls }
  | {
      readonly kind: "installation";
      readonly workload: Workload;
      readonly events: readonly Input[];
    };

export interface RouteOptions {
  readonly allowedLosses?: readonly string[];
  readonly libraries?: Readonly<Partial<Record<"p5" | "three", Vendor>>>;
  readonly reviewLibrary?: Parameters<typeof compileProject>[2];
  readonly threeCore?: Vendor;
  readonly edits?: { readonly base: Compiled; readonly files: Readonly<Record<string, string>> };
}

function build(
  id: string,
  version: string,
  work: CreativeWork,
  options: RouteOptions,
): Project | string {
  const saved = options.edits;
  if (work.kind === "sketch") {
    if (id === "p5" || id === "three" || id === "canvas" || id === "typed-svg") {
      const target = id === "typed-svg" ? "svg" : id;
      if (saved && target !== saved.base.target) return "hand_code_requires_review";
      const library =
        target === "p5" || target === "three" ? options.libraries?.[target] : undefined;
      const project = compileProject(
        work.program,
        {
          target,
          revision: TARGETS[target],
          ...(work.frame === undefined ? {} : { frame: work.frame }),
          ...(library === undefined ? {} : { library }),
        },
        options.reviewLibrary,
      );
      if (project.status === "blocked") return project.reason;
      const { dependency, entrypoint, losses, spans } = project;
      const core = target === "three" ? options.threeCore : undefined;
      if (
        core &&
        (Buffer.byteLength(core.source) > 2_500_000 || sha256(core.source) !== core.digest)
      )
        return "dependency_digest_mismatch";
      if (core && options.reviewLibrary?.("three", TARGETS.three, core.digest) !== true)
        return "dependency_not_reviewed";
      let files = project.files;
      if (saved) {
        const infrastructure = Object.keys(saved.base.files).filter(
          (path) => path.startsWith("vendor/") || path === "kernel.mjs",
        );
        if (infrastructure.some((path) => saved.files[path] !== saved.base.files[path]))
          return "hand_code_requires_review";
        const merged = reconcileSource(saved.base, saved.files, project);
        if (merged.status === "conflict") return "hand_code_conflict";
        files = merged.files;
      }
      const semanticLosses = [...losses];
      if (target === "three") {
        semanticLosses.push("polygonal_circle_edges");
        if (
          work.program.nodes.some(({ op }) =>
            ["flow", "cells", "feedback", "material"].includes(op),
          )
        )
          semanticLosses.push("renderer_compositing_requires_review");
      }
      return {
        files: core ? { ...files, "vendor/three.core.js": core.source } : files,
        entrypoint,
        outputs: target === "svg" ? ["svg"] : ["canvas"],
        losses: semanticLosses,
        requires:
          dependency === "complete" && (target !== "three" || core)
            ? []
            : ["reviewed_offline_library"],
        // Artist insertions can shift generated line numbers.
        ...(saved ? {} : { spans }),
        compilerDigest: project.digest,
      };
    }
    if (id === "processing" || id === "py5") {
      if (saved) return "hand_code_requires_review";
      const project = emitDesktop(work.program, id, version);
      if (project.status === "blocked") return project.reason;
      const entrypoint = id === "processing" ? "PortableSketch/PortableSketch.pde" : "sketch.py";
      return {
        files: { [entrypoint]: project.content },
        entrypoint,
        outputs: ["png"],
        losses: [],
        requires: [],
        spans: project.spans,
        compilerDigest: project.digest,
      };
    }
  }
  if (work.kind === "typography" && id === "typed-svg") {
    const type = composeType(work.lines, work.layout);
    return {
      files: {
        "art.svg": type.svg,
        "layout.json": JSON.stringify({ lines: work.lines, layout: work.layout }, null, 2),
      },
      entrypoint: "art.svg",
      outputs: ["svg"],
      losses: [],
      requires: [],
    };
  }
  if (
    work.kind === "sculpture" &&
    (id === "blender-python" || id === "geometry-nodes" || id === "vex")
  ) {
    const project = emitScene(work.controls, id, version);
    if (project.status === "blocked") return project.losses.join(",");
    return {
      files: {
        [project.nativeArtifact]: project.code,
        "controls.json": JSON.stringify(project.scene.controls, null, 2),
      },
      entrypoint: project.nativeArtifact,
      outputs: id === "vex" ? ["data"] : ["blend"],
      losses: id === "vex" ? ["per_point_height_only"] : [],
      requires: id === "vex" ? ["licensed_houdini_point_wrangle_host"] : [],
      compilerDigest: project.digest,
    };
  }
  if (work.kind === "installation" && (id === "openframeworks" || id === "wgpu-native")) {
    const native = nativeProjects(work.workload, work.events);
    const { required, ...files } = id === "openframeworks" ? native.cpp : native.rust;
    return {
      files: {
        ...files,
        "replay.json": JSON.stringify(
          { workload: native.workload, events: native.replay },
          null,
          2,
        ),
      },
      entrypoint: id === "openframeworks" ? "main.cpp" : "gpu.rs",
      outputs: [],
      losses: native.losses[id],
      requires: [required],
      compilerDigest: native.replayDigest,
    };
  }
  return "emitter_unavailable";
}

/** Generate editable files, then use an exact-bundle host receipt to qualify a runnable recommendation. */
export function routeCreativeWork(
  work: CreativeWork,
  request: TargetRequest,
  host: HostSnapshot,
  options: RouteOptions = {},
) {
  const saved = options.edits;
  if (
    saved &&
    (work.kind !== "sketch" ||
      saved.base.digest !==
        structuredDigest("creative-compiler/v1/project", {
          graph: saved.base.graph,
          target: saved.base.target,
          files: saved.base.files,
        }) ||
      Object.keys(saved.files).length !== Object.keys(saved.base.files).length ||
      Object.keys(saved.files).some((path) => !Object.hasOwn(saved.base.files, path)) ||
      Object.values(saved.files).some(
        (source) => typeof source !== "string" || Buffer.byteLength(source) > 2_500_000,
      ))
  )
    throw new Error("invalid_hand_edit_base");

  // A candidate can be useful for source review even when the host cannot run it.
  const rejected: { id: string; reasons: string[] }[] = [];
  const generated = [];
  const eligible = [];
  const evidence: Evidence[] = [];
  for (const profile of TARGET_CATALOGUE.profiles) {
    if (request.requiredLanguage !== null && request.requiredLanguage !== profile.language)
      continue;
    const project = build(profile.id, profile.version, work, options);
    if (typeof project === "string") {
      rejected.push({ id: profile.id, reasons: [project] });
      continue;
    }
    const digest = structuredDigest("creative-portability/v1/bundle", {
      profile: profile.id,
      version: profile.version,
      files: project.files,
    });
    const candidate = { id: profile.id, runtimeVersion: profile.version, digest, ...project };
    generated.push(candidate);
    const reasons = [];
    if (!request.outputs.every((output) => project.outputs.includes(output)))
      reasons.push("output_adapter_unavailable");
    if (work.kind === "sculpture" && request.effects.includes("folds"))
      reasons.push("effect_adapter_unavailable");
    if (request.artifactDigest !== undefined && request.artifactDigest !== digest)
      reasons.push("artifact_digest_mismatch");
    if (project.losses.some((loss) => !options.allowedLosses?.includes(loss)))
      reasons.push("loss_requires_approval");
    if (project.requires.length > 0) reasons.push("host_adapter_required");
    if (reasons.length > 0) {
      rejected.push({ id: profile.id, reasons });
      continue;
    }
    eligible.push(profile);
    const matches = host.evidence.filter(
      (record) =>
        record.profile === profile.id &&
        record.profileVersion === profile.version &&
        record.sourceDigest === digest &&
        (record.kind === "observed" || request.allowSynthetic),
    );
    evidence.push(
      ...(matches.length
        ? matches
        : [
            {
              profile: profile.id,
              profileVersion: profile.version,
              sourceDigest: digest,
              kind: "observed" as const,
              indexed: false,
              generated: true,
              built: false,
              executed: false,
              independentlyVerified: false,
              gpuClass: null,
              measurements: null,
            },
          ]),
    );
  }
  const selection = selectTarget(
    request,
    { ...host, evidence },
    { ...TARGET_CATALOGUE, profiles: eligible },
  );
  return { ...selection, rejected: [...selection.rejected, ...rejected], generated };
}
