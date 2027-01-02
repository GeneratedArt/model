import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePng, pixelAt } from "../../browser/src/png.ts";
import { digestOf, SHA256, sha256 } from "../../../security/policy/src/index.ts";
import {
  BROWSER_LIMITS,
  runFixture,
  verifiesFixture,
  type SandboxCapability,
} from "../../../packages/artwork-sandbox/src/index.ts";
import {
  Runner,
  type RunContext,
  type CurrentExecutionApproval,
  type Job,
} from "../../../packages/runner/src/index.ts";

const OUTPUT_PATH = "study.svg";
const MAX_OUTPUT = 4096;
const STUDY = String.raw`const { writeFileSync } = require("node:fs");
const shapes = [8, 24, 40].map((x, i) => '<circle cx="' + x + '" cy="' + (8 + 4*i) + '" r="4"/>');
writeFileSync("/output/study.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32">' + shapes.join("") + '</svg>\n');
`;
const EXPECTED =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32"><circle cx="8" cy="8" r="4"/><circle cx="24" cy="12" r="4"/><circle cx="40" cy="16" r="4"/></svg>\n';
const JOB: Job = {
  schema: "generatedart.job/v1",
  jobId: "creative-svg-fixture-v1",
  profile: "node-script",
  entries: ["study.js"],
  artifacts: [{ path: OUTPUT_PATH, maxBytes: MAX_OUTPUT, format: "utf8" }],
  limits: { wallMs: 3000, memoryBytes: 128 * 1024 * 1024, pids: 16, stdioBytes: 1024 },
};

const PYTHON_STUDY = `from pathlib import Path
circles = "".join(f'<circle cx="{x}" cy="{8 + 4*i}" r="4"/>' for i, x in enumerate((8, 24, 40)))
Path("/output/study.svg").write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32">' + circles + '</svg>\\n', encoding="utf-8")
`;
const PYTHON_JOB: Job = {
  ...JOB,
  jobId: "creative-svg-python-fixture-v1",
  profile: "python-script",
  entries: ["main.py"],
};

type FixtureProfile = "node-fixture" | "python-fixture" | "browser-fixture";
const svgFixtures = {
  "node-fixture": { job: JOB, source: STUDY, version: "Node.js 22.24.0" },
  "python-fixture": {
    job: PYTHON_JOB,
    source: PYTHON_STUDY,
    version: "Operator-reviewed Python closure",
  },
};

function fixturePlan(runner: Runner, profile: keyof typeof svgFixtures) {
  const { job, source } = svgFixtures[profile];
  return {
    ...runner.identityFor(job.profile),
    jobDigest: digestOf(job),
    inputDigest: digestOf([[job.entries[0], sha256(source)]]),
    expectedArtifactDigest: sha256(EXPECTED),
  };
}

/** The operator reviews these bindings before supplying a current approval. */
export function nodeFixturePlan(runner: Runner) {
  return fixturePlan(runner, "node-fixture");
}

export function pythonFixturePlan(runner: Runner) {
  return fixturePlan(runner, "python-fixture");
}

interface Observation {
  capabilityDigest: string;
  inputDigest: string;
  jobDigest: string;
  approvalDigest: string | null;
  receiptDigest: string;
  referenceDigest: string;
  limits: { wallMs: number; memoryBytes: number; pids: number; artifactBytes: number };
  artifactDigest: string;
  runtimeIdentity: string;
  runtimeVersion: string;
  artifactBytes: number;
  wallMs: number;
  peakMemoryBytes: number | null;
}

type Attempt = { observation: Observation } | { reason: string };

export function artifactProblem(data: Buffer | null, max: number, expectedDigest: string) {
  if (!data || data.length === 0) return "ARTIFACT_MISSING";
  if (data.length > max) return "ARTIFACT_OVERSIZE";
  if (sha256(data) !== expectedDigest) return "ARTIFACT_MISMATCH";
  return null;
}

/** The expected pixels come from the authored scene, independent of the captured PNG. */
export function matchesStillPixels(image: Buffer): boolean {
  if (image.length < 33 || image.length > BROWSER_LIMITS.screenshotBytes) return false;
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  if (width < 64 || height < 64 || width > 1024 || height > 1024) return false;
  try {
    const raster = decodePng(image);
    const matches = (x: number, y: number, expected: number[]) =>
      pixelAt(raster, x, y).every((value, i) => value === expected[i]);
    return (
      matches(4, 4, [17, 34, 51, 255]) &&
      matches(32, 32, [238, 136, 68, 255]) &&
      matches(60, 60, [17, 34, 51, 255])
    );
  } catch {
    return false;
  }
}

async function replay(
  profile: FixtureProfile,
  attempt: () => Promise<Attempt>,
  cancel?: AbortSignal,
  prerequisite?: string,
) {
  const observations: Observation[] = [];
  let reason = prerequisite ?? null;
  for (let i = 0; reason === null && i < 2; i++) {
    if (cancel?.aborted) {
      reason = "CANCELLED";
      break;
    }
    const result = await attempt();
    if (cancel?.aborted) reason = "CANCELLED";
    else if ("reason" in result) reason = result.reason;
    else observations.push(result.observation);
  }
  const body = {
    schema: "generatedart.toolchain-qualification/v1",
    profile,
    evidenceClass: "synthetic",
    status:
      reason === null
        ? "REPLAYED"
        : observations.length === 0 && prerequisite
          ? "NOT_RUN"
          : "INCOMPLETE",
    reason,
    observations,
  } as const;
  return { ...body, digest: digestOf(body) };
}

export function qualifyNodeFixture(
  runner: Runner,
  context: RunContext,
  approval: CurrentExecutionApproval,
  cancel?: AbortSignal,
) {
  return qualifySvgFixture("node-fixture", runner, context, approval, cancel);
}

export function qualifyPythonFixture(
  runner: Runner,
  context: RunContext,
  approval: CurrentExecutionApproval,
  cancel?: AbortSignal,
) {
  return qualifySvgFixture("python-fixture", runner, context, approval, cancel);
}

async function qualifySvgFixture(
  profile: keyof typeof svgFixtures,
  runner: Runner,
  context: RunContext,
  approval: CurrentExecutionApproval,
  cancel?: AbortSignal,
) {
  const plan = fixturePlan(runner, profile);
  const { job, source, version } = svgFixtures[profile];
  return replay(
    profile,
    async () => {
      const input = mkdtempSync(join(tmpdir(), "gart-creative-fixture-"));
      try {
        const entry = job.entries[0];
        if (entry === undefined) throw new Error("fixed fixture entry missing");
        writeFileSync(join(input, entry), source);
        const result = await runner.runBound(job, input, context, approval, cancel);
        const { receipt, evidence } = result;
        if (receipt.outcome !== "COMPLETED") return { reason: receipt.reason ?? receipt.outcome };
        if (
          !runner.verifies(result) ||
          !receipt.approvalDigest ||
          !receipt.toolchainDigest ||
          !receipt.inputDigest ||
          !receipt.jobDigest ||
          !receipt.limits ||
          !receipt.clean ||
          receipt.survivors !== 0 ||
          !receipt.resourceReadback
        )
          return { reason: "UNVERIFIED_EXECUTION" };
        if (receipt.exitCode !== 0) return { reason: "NONZERO_EXIT" };
        if (receipt.undeclaredFiles !== 0) return { reason: "UNDECLARED_ARTIFACT" };
        const artifact = evidence?.artifacts.get(OUTPUT_PATH) ?? null;
        const reason = artifactProblem(artifact, MAX_OUTPUT, plan.expectedArtifactDigest);
        if (reason || !artifact) return { reason: reason ?? "ARTIFACT_MISSING" };
        return {
          observation: {
            capabilityDigest: receipt.capabilityDigest,
            inputDigest: receipt.inputDigest,
            jobDigest: receipt.jobDigest,
            approvalDigest: receipt.approvalDigest,
            receiptDigest: digestOf(receipt),
            referenceDigest: plan.expectedArtifactDigest,
            limits: {
              wallMs: receipt.limits.wallMs,
              memoryBytes: receipt.limits.memoryBytes,
              pids: receipt.limits.pids,
              artifactBytes: MAX_OUTPUT,
            },
            artifactDigest: sha256(artifact),
            artifactBytes: artifact.length,
            runtimeIdentity: receipt.toolchainDigest,
            runtimeVersion: version,
            wallMs: receipt.wallMs,
            peakMemoryBytes: receipt.resourceReadback.peakMemoryBytes,
          },
        };
      } finally {
        rmSync(input, { recursive: true, force: true });
      }
    },
    cancel,
    runner.capability.status !== "AVAILABLE"
      ? "ISOLATION_UNAVAILABLE"
      : plan.toolchainDigest === null
        ? "RUNTIME_BUNDLE_MISSING"
        : undefined,
  );
}

export async function qualifyBrowserFixture(
  capability: SandboxCapability,
  pin: { launcherDigest: string; expectedArtifactDigest: string },
  cancel?: AbortSignal,
) {
  const { launcherDigest, expectedArtifactDigest } = pin;
  const prerequisite =
    capability.fixtures !== "AVAILABLE"
      ? "ISOLATION_UNAVAILABLE"
      : !SHA256.test(launcherDigest) || launcherDigest !== capability.browserDigest
        ? "TOOLCHAIN_UNPINNED"
        : !SHA256.test(expectedArtifactDigest)
          ? "REFERENCE_MISSING"
          : undefined;
  return replay(
    "browser-fixture",
    async () => {
      const result = await runFixture(
        "still",
        capability,
        cancel ? { mode: "direct", cancel } : { mode: "direct" },
      );
      const { receipt, run } = result;
      if (receipt.outcome !== "RENDERED") return { reason: receipt.reason ?? receipt.outcome };
      if (
        !verifiesFixture(result, capability) ||
        !run?.browserVersion ||
        !receipt.bundleDigest ||
        !receipt.limits
      )
        return { reason: "UNVERIFIED_EXECUTION" };
      const artifact = run.screenshot;
      const reason = artifactProblem(
        artifact,
        BROWSER_LIMITS.screenshotBytes,
        expectedArtifactDigest,
      );
      if (reason || !artifact) return { reason: reason ?? "ARTIFACT_MISSING" };
      if (!matchesStillPixels(artifact)) return { reason: "PIXEL_MISMATCH" };
      return {
        observation: {
          capabilityDigest: receipt.capabilityDigest,
          inputDigest: receipt.bundleDigest,
          jobDigest: digestOf({
            fixture: "still",
            mode: "direct",
            inputDigest: receipt.bundleDigest,
            limits: receipt.limits,
          }),
          approvalDigest: null,
          receiptDigest: digestOf(receipt),
          referenceDigest: expectedArtifactDigest,
          limits: {
            wallMs: receipt.limits.wallMs,
            memoryBytes: receipt.limits.memoryBytes,
            pids: receipt.limits.pids,
            artifactBytes: receipt.limits.screenshotBytes,
          },
          artifactDigest: sha256(artifact),
          artifactBytes: artifact.length,
          runtimeIdentity: launcherDigest,
          runtimeVersion: run.browserVersion,
          wallMs: receipt.wallMs,
          peakMemoryBytes: run.peakMemoryBytes ?? null,
        },
      };
    },
    cancel,
    prerequisite,
  );
}
