import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import type { SandboxCapability } from "../../../packages/artwork-sandbox/src/sandbox.ts";
import type { Capability } from "../../../packages/runner/src/capability.ts";

const PROFILE_DATA = {
  "node-fixture": {
    boundary: "runner",
    projectKind: "creative-code",
    tool: "node-22.24.0-linux-x64",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "browser-fixture": {
    boundary: "artwork-fixture",
    projectKind: "creative-code",
    tool: "chromium",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "engineering-test": {
    boundary: "runner",
    projectKind: "engineering-test",
    tool: "node-22.24.0-linux-x64",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "python-script": {
    boundary: "unregistered",
    projectKind: "creative-code",
    tool: "python3",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "rust-native": {
    boundary: "unregistered",
    projectKind: "native-renderer",
    tool: "cargo",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
  "browser-webgl": {
    boundary: "unregistered",
    projectKind: "gpu-webgl",
    tool: "chromium",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
  "browser-webgpu": {
    boundary: "unregistered",
    projectKind: "gpu-webgpu",
    tool: "chromium",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
  "media-offline": {
    boundary: "unregistered",
    projectKind: "media",
    tool: "ffmpeg",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "processing-jvm": {
    boundary: "unregistered",
    projectKind: "creative-code",
    tool: "processing-java",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
  "python-py5": {
    boundary: "unregistered",
    projectKind: "creative-code",
    tool: "py5",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "rust-wgpu": {
    boundary: "unregistered",
    projectKind: "native-graphics",
    tool: "cargo",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
  "cpp-openframeworks": {
    boundary: "unregistered",
    projectKind: "native-graphics",
    tool: "clang++",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
  "shader-validator": {
    boundary: "unregistered",
    projectKind: "shader",
    tool: "naga",
    phases: ["validate", "build", "cleanup", "replay"],
  },
  "blender-headless": {
    boundary: "unregistered",
    projectKind: "scene",
    tool: "blender",
    phases: ["validate", "launch", "capture", "cleanup", "replay"],
  },
  "faust-dsp": {
    boundary: "unregistered",
    projectKind: "dsp",
    tool: "faust",
    phases: ["validate", "build", "launch", "capture", "cleanup", "replay"],
  },
} as const;

export const PROFILE_IDS = Object.freeze(
  Object.keys(PROFILE_DATA),
) as readonly (keyof typeof PROFILE_DATA)[];
type ProfileId = (typeof PROFILE_IDS)[number];
export type Phase = (typeof PROFILE_DATA)[ProfileId]["phases"][number];

interface HostProbes {
  runner: Capability;
  browser: SandboxCapability;
  /** Resolved by the host from registered artifacts. Descriptive only. */
  toolchains: ReadonlyMap<
    string,
    { installed: boolean; approvedDigest: string | null; observedDigest: string | null }
  >;
}

const SHA256 = /^sha256:[0-9a-f]{64}$/;

/** Produces a report only. Existing runner or artwork admission is required for launch. */
export function inspectProfile(profile: string, probes: HostProbes) {
  if (!Object.hasOwn(PROFILE_DATA, profile))
    return { status: "NOT_RUN", reason: "UNKNOWN_PROFILE" } as const;
  const definition = PROFILE_DATA[profile as ProfileId];
  const toolchain = probes.toolchains.get(definition.tool);
  const pinned =
    toolchain?.installed === true &&
    toolchain.approvedDigest !== null &&
    SHA256.test(toolchain.approvedDigest) &&
    toolchain.approvedDigest === toolchain.observedDigest;
  const boundary = definition.boundary === "runner" ? probes.runner : probes.browser;
  const capability =
    definition.boundary === "runner"
      ? probes.runner.status === "AVAILABLE" && probes.runner.level === "container"
      : probes.browser.fixtures === "AVAILABLE" && probes.browser.level === "container";
  const reason =
    definition.boundary === "unregistered"
      ? "PROFILE_NOT_REGISTERED"
      : !capability
        ? "ISOLATION_UNAVAILABLE"
        : !toolchain?.installed
          ? "TOOL_MISSING"
          : !pinned
            ? "TOOLCHAIN_UNPINNED"
            : "AWAITING_INDEPENDENT_EXECUTION";
  const receipt = {
    schema: "generatedart.toolchain-inventory/v1",
    profile,
    status: "NOT_RUN",
    reason,
    tool: definition.tool,
    projectKind: definition.projectKind,
    boundary: definition.boundary,
    capabilityDigest: definition.boundary === "unregistered" ? null : boundary.digest,
    blockedBy: definition.boundary === "unregistered" ? null : boundary.blockedBy,
    installed: toolchain?.installed === true,
    toolchainPinned: pinned,
    phases: definition.phases.map((phase) => ({ phase, status: "NOT_RUN" })),
  } as const;
  return { ...receipt, digest: structuredDigest("creative-toolchain-inventory/v1", receipt) };
}

export * from "./qualification.ts";
