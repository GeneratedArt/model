import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePng } from "../../browser/src/png.ts";
import { sha256 } from "../../../security/policy/src/index.ts";
import {
  probeSandbox,
  type SandboxCapability,
} from "../../../packages/artwork-sandbox/src/index.ts";
import { Runner, type RunContext } from "../../../packages/runner/src/index.ts";
import {
  artifactProblem,
  matchesStillPixels,
  nodeFixturePlan,
  pythonFixturePlan,
  qualifyBrowserFixture,
  qualifyNodeFixture,
  qualifyPythonFixture,
} from "../src/index.ts";

const context: RunContext = {
  subject: "creative-toolchain-review",
  profile: "engineering-runner",
  project: "generatedart-model",
  now: 1,
  halted: false,
  instructionOrigin: "task",
  usage: { requests: 0, bytes: 0, wallMs: 0 },
  resourceClassification: "internal",
};

test("capture rejects missing, oversized, blank and unexpected output", () => {
  const bytes = Buffer.from("<svg><circle/></svg>");
  const digest = sha256(bytes);
  assert.equal(artifactProblem(null, 64, digest), "ARTIFACT_MISSING");
  assert.equal(artifactProblem(Buffer.alloc(0), 64, digest), "ARTIFACT_MISSING");
  assert.equal(artifactProblem(Buffer.alloc(65), 64, digest), "ARTIFACT_OVERSIZE");
  assert.equal(artifactProblem(Buffer.from("<svg/>"), 64, digest), "ARTIFACT_MISMATCH");
  assert.equal(artifactProblem(bytes, 64, digest), null);
});

test("a serialized positive browser capability and matching pin cannot start a render", async () => {
  const launcherDigest = sha256("descriptive launch pin");
  const browser: SandboxCapability = {
    fixtures: "AVAILABLE",
    blockedBy: null,
    artwork: "BLOCKED",
    artworkBlockedBy: "NO_VM_BOUNDARY",
    gpu: "BLOCKED",
    gpuBlockedBy: "NO_ENFORCEABLE_GPU_ISOLATION",
    level: "container",
    checks: {},
    browserVersion: "fixture-value",
    browserDigest: launcherDigest,
    digest: sha256("capability"),
  };
  const expectedArtifactDigest = sha256("reference");
  const unpinned = await qualifyBrowserFixture(browser, {
    launcherDigest: sha256("other"),
    expectedArtifactDigest,
  });
  assert.deepEqual(
    [unpinned.status, unpinned.reason, unpinned.observations],
    ["NOT_RUN", "TOOLCHAIN_UNPINNED", []],
  );
  const forged = await qualifyBrowserFixture(browser, { launcherDigest, expectedArtifactDigest });
  assert.deepEqual(
    [forged.status, forged.reason, forged.observations],
    ["INCOMPLETE", "UNVERIFIED_CAPABILITY", []],
  );
  const missing = await qualifyBrowserFixture(
    { ...browser, fixtures: "BLOCKED" },
    { launcherDigest, expectedArtifactDigest },
  );
  assert.deepEqual(
    [missing.status, missing.reason, missing.observations],
    ["NOT_RUN", "ISOLATION_UNAVAILABLE", []],
  );
});

const runner = await Runner.create();
test("the Node fixture either reports the blocked host or obtains two exact observations", async () => {
  const plan = nodeFixturePlan(runner);
  const toolchainDigest = plan.toolchainDigest;
  const result = await qualifyNodeFixture(runner, context, () => {
    assert.ok(toolchainDigest);
    return {
      approval: {
        schema: "generatedart.execution-approval/v1",
        project: context.project,
        jobDigest: plan.jobDigest,
        inputDigest: plan.inputDigest,
        toolchainDigest,
        policyDigest: plan.policyDigest,
        expiresAt: 100,
      },
      now: 2,
    };
  });
  if (runner.capability.status === "BLOCKED") {
    assert.deepEqual(
      [result.status, result.reason, result.observations],
      ["NOT_RUN", "ISOLATION_UNAVAILABLE", []],
    );
    return;
  }
  assert.equal(result.status, "REPLAYED");
  assert.equal(result.observations.length, 2);
  assert.ok(
    result.observations.every((item) => item.artifactDigest === plan.expectedArtifactDigest),
  );
});

test("a real browser qualification requires an independently supplied reference", async () => {
  const browser = await probeSandbox();
  const result = await qualifyBrowserFixture(browser, {
    launcherDigest: browser.browserDigest ?? "",
    expectedArtifactDigest: "",
  });
  assert.equal(result.status, "NOT_RUN");
  assert.equal(
    result.reason,
    browser.fixtures === "AVAILABLE" ? "REFERENCE_MISSING" : "ISOLATION_UNAVAILABLE",
  );
});

test("the browser fixture oracle detects blank, corrupted and oversized images", () => {
  const size = 64;
  const rgba = new Uint8Array(size * size * 4);
  const image = () => Buffer.from(encodePng({ width: size, height: size, rgba }));
  assert.equal(matchesStillPixels(image()), false);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inSquare = x >= 8 && x < 56 && y >= 8 && y < 56;
      rgba.set(inSquare ? [238, 136, 68, 255] : [17, 34, 51, 255], (y * size + x) * 4);
    }
  }
  assert.equal(matchesStillPixels(image()), true);
  assert.equal(matchesStillPixels(image().subarray(0, 40)), false);
  const giant = image();
  giant.writeUInt32BE(65_536, 16);
  assert.equal(matchesStillPixels(giant), false);
});

test("the Python fixture has its own approval material and no portable fallback", async () => {
  const node = nodeFixturePlan(runner);
  const python = pythonFixturePlan(runner);
  assert.notEqual(python.inputDigest, node.inputDigest);
  assert.notEqual(python.jobDigest, node.jobDigest);
  assert.equal(python.expectedArtifactDigest, node.expectedArtifactDigest);
  let approvalReads = 0;
  const result = await qualifyPythonFixture(runner, context, () => {
    approvalReads++;
    return null;
  });
  assert.equal(result.status, "NOT_RUN");
  assert.equal(
    result.reason,
    runner.capability.status === "AVAILABLE" ? "RUNTIME_BUNDLE_MISSING" : "ISOLATION_UNAVAILABLE",
  );
  assert.deepEqual(result.observations, []);
  assert.equal(approvalReads, 0);
});
