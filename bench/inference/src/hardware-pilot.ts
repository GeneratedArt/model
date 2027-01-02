import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonicalize, sha256 } from "@generatedart/contracts";
import { systemClock } from "@generatedart/gateway";
import { percentiles } from "@generatedart/telemetry";
import { hardware } from "../../../apps/local-studio/src/hardware.ts";
import {
  createNeuralGateway,
  inspectNeural,
  type NativeObservation,
  type NeuralApproval,
} from "../../../apps/local-studio/src/neural.ts";
import { DeviceAdmission, type HeldLease } from "../../../packages/device-admission/src/index.ts";
import { describeHost, systemCpuMemory } from "./host.ts";
import { CONTEXTS, CONCURRENCIES, QUANTIZATIONS, type Quantization } from "./matrix.ts";
import { toReceipt } from "./report.ts";
import { MEASURED, runCell, WARMUPS } from "./run.ts";
import { structuredLookupTask } from "./workload.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));

export function approvedPrecision(value: string): Quantization | null {
  if (/^q4(?:_[a-z0-9]+)*$/iu.test(value)) return "4bit";
  if (/^q8(?:_[a-z0-9]+)*$/iu.test(value)) return "8bit";
  if (/^(?:f16|bf16|f32)$/iu.test(value)) return "reference";
  return null;
}

export function pilotScope(grant: NeuralApproval, precision: Quantization) {
  if (grant.contextTokens !== 4096) return "context_not_approved";
  if (!grant.routes.includes("code")) return "code_route_not_approved";
  if (approvedPrecision(grant.artifact.quantization) !== precision) return "precision_not_approved";
  return null;
}

function cleanRevision() {
  const git = (args: string[]) =>
    spawnSync("/usr/bin/git", ["-C", root, ...args], {
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      encoding: "utf8",
      timeout: 5000,
    });
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain"]);
  if (head.status !== 0 || status.status !== 0 || status.stdout !== "") return null;
  const revision = head.stdout.trim();
  return /^[a-f0-9]{40}$/u.test(revision) ? revision : null;
}

/** Operators can run one explicitly approved artifact. The current backend reloads on every request. */
export async function runHardwarePilot(
  profile: string,
  precision: Quantization,
  seed: number,
  bytesPerToken: number,
  signal: AbortSignal,
) {
  const blocked = (reason: string) => ({
    status: "BLOCKED" as const,
    reason,
    capacity: { status: "hardware_blocked", reason: "no_observed_measurements" },
  });
  if (
    !QUANTIZATIONS.includes(precision) ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    !Number.isFinite(bytesPerToken) ||
    bytesPerToken < 1 ||
    bytesPerToken > 8
  )
    return blocked("invalid_protocol");
  if (signal.aborted) return blocked("cancelled");
  const revision = cleanRevision();
  if (revision === null) return blocked("revision_unverified");
  const check = inspectNeural(profile);
  if (check.status === "BLOCKED") return blocked(check.reason);
  const { approval: grant, approvalDigest } = check;
  const denial = pilotScope(grant, precision);
  if (denial !== null) return blocked(denial);

  const context = 4096;
  const maxOutputTokens = Math.min(128, grant.maxOutputTokens);
  const startedAt = new Date().toISOString();
  const host = await describeHost();
  const cell = {
    candidate: grant.artifact.modelId,
    route: "code",
    runtime: "llama.cpp",
    quantization: precision,
    contextTokens: context,
    concurrency: 1,
    phase: "cold",
  } as const;
  const pinned = {
    revision: grant.artifact.revision,
    weightsDigest: `sha256:${grant.artifact.weightsDigest}` as const,
  };
  const leases = new Map<string, HeldLease>();
  const ceiling = grant.memoryBytes + grant.renderHeadroomBytes;
  const broker = new DeviceAdmission({
    clock: systemClock,
    sample: (device) => {
      const { freeBytes } = hardware();
      return device !== "cpu" || freeBytes === null
        ? null
        : {
            kind: "system",
            epoch: 1,
            allocatableBytes: Math.min(freeBytes, ceiling),
            sampledAtMs: systemClock.now(),
          };
    },
    leases,
    maxSampleAgeMs: 2000,
    maxQueuedPerDevice: 0,
  });
  const proof: { last: NativeObservation | null } = { last: null };
  const recipe = {
    revision,
    approvalDigest,
    runtimeVersion: grant.runtimeVersion,
    runtimeDigest: grant.runtimeDigest,
    workerSourceDigest: grant.workerSourceDigest,
    supervisorDigest: grant.supervisor.digest,
    licenseEvidenceDigest: grant.artifact.licenseDigest,
    tokenizerDigest: grant.artifact.tokenizerDigest,
    workload: "structured-lookup/v1",
    cell,
    pinned,
    seed,
    bytesPerToken,
    maxOutputTokens,
    deadlineMs: grant.wallMs,
    memoryBytes: grant.memoryBytes,
    renderHeadroomBytes: grant.renderHeadroomBytes,
    warmups: WARMUPS,
    measured: MEASURED,
  } as const;
  const result = await runCell(
    { cell, pinned, blocked: [] },
    {
      machine: `approved-${sha256(grant.hostDigest).slice(7, 23)}`,
      evidenceClass: "observed",
      processPerRequest: true,
      signal,
      seed,
      requestScope: {
        project: grant.project,
        purpose: "local-inference",
        sampling: { temperature: 0, seed: 0 },
      },
      expectedTokenizer: grant.artifact.tokenizerDigest,
      matchedPromptKey: "structured-lookup/v1",
      workload: (_route, taskSeed, promptBytes) => structuredLookupTask(taskSeed, promptBytes),
      deadlineMs: grant.wallMs,
      maxOutputTokens,
      memoryFloorBytes: Math.max(1, grant.renderHeadroomBytes),
      memory: async () => {
        const memory = await systemCpuMemory();
        const { freeBytes } = hardware();
        return memory === null || freeBytes === null
          ? null
          : { ...memory, availableBytes: Math.min(memory.availableBytes, freeBytes) };
      },
      open: async () => ({
        gateway: createNeuralGateway(check, broker, (receipt) => {
          proof.last = receipt;
        }),
        runtimeVersion: grant.runtimeVersion,
        bytesPerToken,
        takeNativeTiming: ({ usage }) => {
          const observation = proof.last;
          proof.last = null;
          if (
            observation === null ||
            observation.inputTokens !== usage.inputTokens ||
            observation.outputTokens !== usage.outputTokens
          )
            return null;
          return { firstTokenMs: observation.firstTokenMs, elapsedMs: observation.elapsedMs };
        },
        close: async () => {
          // A gateway can return cancellation before the supervisor finishes reaping.
          const deadline = systemClock.now() + 5000;
          while (leases.size > 0) {
            if (
              systemClock.now() >= deadline ||
              [...leases.values()].some((lease) => lease.quarantined)
            )
              throw new Error("teardown_unconfirmed");
            await delay(20);
          }
        },
      }),
    },
  );
  if (cleanRevision() !== revision) return blocked("revision_changed");
  const recipeDigest = sha256(canonicalize(recipe));
  const recorded = toReceipt(result, {
    subject: { repositoryId: 1510083655, repository: "GeneratedArt/model", revision },
    actorId: "local-bench",
    policyVersion: "cpu-gguf-v1",
    startedAt,
    finishedAt: new Date().toISOString(),
    host,
    recipeDigest,
  });
  const rows = result.status === "blocked" ? [] : result.rows;
  const decode = rows.flatMap(({ nativeTiming, outputTokens }) => {
    if (
      !nativeTiming ||
      nativeTiming.firstTokenMs === null ||
      outputTokens === null ||
      outputTokens < 2
    )
      return [];
    const tailMs = nativeTiming.elapsedMs - nativeTiming.firstTokenMs;
    return tailMs > 0 ? [((outputTokens - 1) * 1000) / tailMs] : [];
  });
  return {
    status:
      result.status === "complete" && result.closed
        ? ("TRIAL_COMPLETE" as const)
        : ("TRIAL_INCOMPLETE" as const),
    recipe,
    recipeDigest,
    result,
    ...recorded,
    nativeFirstTokenMs: percentiles(
      rows.flatMap(({ nativeTiming }) =>
        nativeTiming?.firstTokenMs == null ? [] : [nativeTiming.firstTokenMs],
      ),
    ),
    nativePostFirstTokenTokensPerSecond: percentiles(decode),
    structuredOutput: {
      valid: rows.filter((row) => row.structuredOutputValid === true).length,
      total: rows.length,
    },
    startupOnlyMs: null,
    prefillOnlyTokensPerSecond: null,
    energyMillijoules: null,
    cost: null,
    coverage: QUANTIZATIONS.flatMap((arm) =>
      CONTEXTS.flatMap((contextTokens) =>
        CONCURRENCIES.map((concurrency) => ({
          precision: arm,
          contextTokens,
          concurrency,
          reason:
            contextTokens !== context || concurrency !== 1
              ? "runtime_profile_unsupported"
              : arm !== precision
                ? "separate_approval_required"
                : "warm_resident_and_rendering_not_measured",
        })),
      ),
    ),
    capacity: { status: "hardware_blocked", reason: "warm_resident_and_rendering_not_measured" },
  };
}
