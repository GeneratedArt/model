import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectProfile, PROFILE_IDS } from "../src/index.ts";

const digest = "sha256:" + "1".repeat(64);
const unavailable: Parameters<typeof inspectProfile>[1] = {
  runner: { status: "BLOCKED", level: "none", checks: {}, blockedBy: "containment", digest },
  browser: {
    fixtures: "BLOCKED",
    level: "none",
    checks: {},
    blockedBy: "namespaceSetup",
    artwork: "BLOCKED",
    artworkBlockedBy: "NO_VM_BOUNDARY",
    gpu: "BLOCKED",
    gpuBlockedBy: "NO_ENFORCEABLE_GPU_ISOLATION",
    browserVersion: null,
    digest,
  },
  toolchains: new Map(),
};
test("profiles distinguish missing containment, unregistered targets and unknown targets", () => {
  const reports = PROFILE_IDS.map((id) => inspectProfile(id, unavailable));
  assert.deepEqual(new Set(reports.map(({ status }) => status)), new Set(["NOT_RUN"]));
  assert.equal(inspectProfile("node-fixture", unavailable).reason, "ISOLATION_UNAVAILABLE");
  assert.equal(inspectProfile("python-py5", unavailable).reason, "PROFILE_NOT_REGISTERED");
  assert.equal(inspectProfile("constructor", unavailable).reason, "UNKNOWN_PROFILE");
});
test("a tool pin mismatch or a descriptive positive probe grants no run", () => {
  const host = {
    ...unavailable,
    browser: {
      ...unavailable.browser,
      fixtures: "AVAILABLE" as const,
      level: "container" as const,
    },
  };
  assert.equal(inspectProfile("browser-fixture", host).reason, "TOOL_MISSING");
  const toolchains = new Map([
    [
      "chromium",
      { installed: true, approvedDigest: digest, observedDigest: null as string | null },
    ],
  ]);
  assert.equal(
    inspectProfile("browser-fixture", { ...host, toolchains }).reason,
    "TOOLCHAIN_UNPINNED",
  );
  toolchains.set("chromium", { installed: true, approvedDigest: digest, observedDigest: digest });
  assert.deepEqual(
    [
      inspectProfile("browser-fixture", { ...host, toolchains }).status,
      inspectProfile("browser-fixture", { ...host, toolchains }).reason,
    ],
    ["NOT_RUN", "AWAITING_INDEPENDENT_EXECUTION"],
  );
});

test("CPU lanes require the existing runner and the GPU lanes stay unavailable", () => {
  for (const name of ["python-script", "rust-native", "media-offline", "shader-validator"])
    assert.equal(inspectProfile(name, unavailable).reason, "ISOLATION_UNAVAILABLE");
  for (const name of ["browser-webgl", "browser-webgpu"])
    assert.equal(inspectProfile(name, unavailable).reason, "PROFILE_NOT_REGISTERED");
});
