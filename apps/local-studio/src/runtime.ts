import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  openSync,
  closeSync,
  existsSync,
  fstatSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceAdmission, runAdmitted } from "../../../packages/device-admission/src/index.ts";
import {
  AdapterError,
  Gateway,
  systemClock,
  type ModelAdapter,
} from "../../../packages/gateway/src/index.ts";
import type { Identity, Invocation } from "../../../native/contracts/v1/frames.mjs";
import { exchange, type Executables } from "./exchange.ts";
import { hardware } from "./hardware.ts";
import { FIXTURES, LocalStudio, type Capability, type Fixture } from "./studio.ts";

const IDENTITY: Identity = {
  adapter_id: "fixture",
  model_id: "tiny-studio",
  revision: "v1",
  artifact_digest: "e4376d77ea7a0d115a2cc5647b3e79ed07ff5807c923511205175feef1f1c0ee",
  tokenizer_digest: "191fa1a086a4e85701b0d8468b8245e2362d7c5aaa89fbaf78ac0ec71bd3ea76",
};
const RAM = 256 * 1024 * 1024;
const MAX_TOOL_BYTES = 64 * 1024 * 1024;
const relative = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const WORKER = relative("../../../native/python/runtime/worker.py");
const ARTIFACT = relative("../../../native/python/runtime/fixtures/studio-model.json");
const TOKENIZER = relative("../../../native/python/runtime/fixtures/tokenizer.json");
const SOURCES = [
  WORKER,
  relative("../../../native/python/runtime/fixture_adapter.py"),
  relative("../../../native/python/runtime/fixtures/studio-manifest.json"),
  relative("../../../native/contracts/v1/frames.py"),
  relative("../../../native/contracts/v1/frame.schema.json"),
];
const SHA256 = /^[a-f0-9]{64}$/u;

interface Tool {
  path: string;
  digest: string;
}

/** Reads bounded regular files. This is a fixture installation identity, not live attestation. */
function measure(file: string, limit: number): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > limit) throw new Error("file outside profile");
    const content = Buffer.alloc(before.size + 1);
    // readFileSync on a concurrently growing file is not bounded.
    const filled = readMeasured(fd, content);
    const after = fstatSync(fd);
    if (
      filled !== before.size ||
      !after.isFile() ||
      after.ctimeMs !== before.ctimeMs ||
      after.mtimeMs !== before.mtimeMs
    )
      throw new Error("changed fixture input");
    return createHash("sha256").update(content.subarray(0, filled)).digest("hex");
  } finally {
    closeSync(fd);
  }
}

function readMeasured(fd: number, content: Buffer): number {
  let filled = 0;
  while (filled < content.length) {
    const got = readSync(fd, content, filled, content.length - filled, null);
    if (got === 0) break;
    filled += got;
  }
  return filled;
}

function installation(supervisor: Tool, python: Tool): { id: string; tools: Executables } | null {
  try {
    if (!isAbsolute(supervisor.path) || !isAbsolute(python.path)) return null;
    const tools = {
      supervisor: realpathSync(supervisor.path),
      python: realpathSync(python.path),
      worker: WORKER,
    };
    if (
      measure(tools.supervisor, MAX_TOOL_BYTES) !== supervisor.digest ||
      measure(tools.python, MAX_TOOL_BYTES) !== python.digest ||
      measure(ARTIFACT, 8192) !== IDENTITY.artifact_digest ||
      measure(TOKENIZER, 8192) !== IDENTITY.tokenizer_digest
    )
      return null;
    const sources = SOURCES.map((source) => measure(source, 65_536));
    return {
      tools,
      id: createHash("sha256")
        .update(JSON.stringify([tools, supervisor.digest, python.digest, sources]))
        .digest("hex"),
    };
  } catch {
    return null;
  }
}

export function fixtureBroker() {
  return new DeviceAdmission({
    leases: new Map(),
    clock: systemClock,
    maxSampleAgeMs: 1000,
    maxQueuedPerDevice: 2,
    sample: (pool) => {
      const { freeBytes } = hardware();
      return pool === "cpu" && freeBytes !== null
        ? { kind: "system", epoch: 1, sampledAtMs: systemClock.now(), allocatableBytes: freeBytes }
        : null;
    },
  });
}

export function fixtureStudio(env: NodeJS.ProcessEnv, selected: boolean, broker = fixtureBroker()) {
  const supervisor = {
    path: env["GART_FIXTURE_SUPERVISOR"] ?? "",
    digest: env["GART_FIXTURE_SUPERVISOR_SHA256"] ?? "",
  };
  const python = {
    path: env["GART_FIXTURE_PYTHON"] ?? "",
    digest: env["GART_FIXTURE_PYTHON_SHA256"] ?? "",
  };
  const expiresAt = Number(env["GART_FIXTURE_EXPIRES_AT_MS"] ?? "0");
  const configured =
    selected &&
    supervisor.path !== "" &&
    python.path !== "" &&
    SHA256.test(supervisor.digest) &&
    SHA256.test(python.digest) &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > 0;
  const profile = {
    alias: "fixture",
    model: IDENTITY.model_id,
    artifactDigest: IDENTITY.artifact_digest,
    tokenizerDigest: IDENTITY.tokenizer_digest,
    expiresAtMs: expiresAt,
    requiredBytes: RAM,
    fixtures: FIXTURES,
  };
  const inspect = (): Capability => {
    const host = hardware();
    const available =
      configured &&
      host.platform === "linux" &&
      ["unshare", "setpriv", "prlimit"].every((helper) => existsSync(`/usr/bin/${helper}`));
    const checked = available ? installation(supervisor, python) : null;
    return {
      installation: available ? "present" : "missing",
      authorization: configured ? "allowed" : "denied",
      qualification: checked ? "synthetic" : "unavailable",
      runtime: available ? "supervised-python-fixture" : null,
      device: available ? "cpu" : null,
      model: checked ? IDENTITY.model_id : null,
      artifactDigest: checked ? IDENTITY.artifact_digest : null,
      tokenizerDigest: checked ? IDENTITY.tokenizer_digest : null,
      contextTokens: checked ? 128 : null,
      freeBytes: host.freeBytes,
      launchIdentity: checked?.id ?? null,
      fixtures: checked ? FIXTURES : [],
    };
  };

  return new LocalStudio(configured ? [profile] : [], {
    now: Date.now,
    inspect,
    run: async (launchIdentity, task: Fixture, signal) => {
      const launch = installation(supervisor, python);
      if (launch?.id !== launchIdentity || signal.aborted || Date.now() >= expiresAt)
        throw new Error("fixture authorization ended");
      const requestId = randomUUID();
      const deadline = systemClock.now() + 2_500;
      const adapter: ModelAdapter = {
        id: IDENTITY.adapter_id,
        runtime: "supervised-python-fixture",
        hosting: "in_process",
        synthetic: true,
        concurrency: 1,
        countTokens: async () => null,
        embed: async () => {
          throw new AdapterError("unavailable", "fixture operation");
        },
        rerank: async () => {
          throw new AdapterError("unavailable", "fixture operation");
        },
        async *chat(call, work) {
          const outcome = await runAdmitted(
            broker,
            {
              deviceId: "cpu",
              jobId: requestId,
              epoch: 1,
              kind: "system",
              modelDigest: IDENTITY.artifact_digest,
              residentIdentity: null,
              residentBytes: 0,
              peakAdditionalBytes: RAM,
              renderReserveBytes: 0,
              deadlineMs: deadline,
            },
            work,
            async () => {
              const current = installation(supervisor, python);
              const remaining = Math.floor(deadline - systemClock.now());
              if (
                work.aborted ||
                remaining <= 0 ||
                Date.now() >= expiresAt ||
                current?.id !== launch.id
              )
                return {
                  value: { state: "error", code: "unavailable" } as const,
                  teardown: "confirmed_stopped",
                };
              const request: Invocation = {
                type: "invoke",
                protocol_version: 1,
                request_id: requestId,
                identity: IDENTITY,
                deadline_ms: remaining,
                context_limit: 128,
                max_output_tokens: call.maxOutputTokens,
                operation: "generate",
                messages: call.messages,
              };
              return exchange(current.tools, request, work);
            },
          );
          if (outcome.status !== "completed" || outcome.value.state !== "result")
            throw new AdapterError("unavailable", "fixture execution");
          const { value } = outcome;
          yield* value.chunks.map((text) => ({ type: "text", text }) as const);
          yield {
            type: "usage",
            inputTokens: value.result.usage.input_tokens,
            outputTokens: value.result.usage.output_tokens,
          };
          yield { type: "done", finish: value.result.finish };
        },
      };
      const gateway = new Gateway({
        adapters: [adapter],
        models: [
          {
            id: IDENTITY.model_id,
            adapterId: adapter.id,
            runtimeName: IDENTITY.model_id,
            revision: IDENTITY.revision,
            weightsDigest: `sha256:${IDENTITY.artifact_digest}`,
            tokenizer: IDENTITY.tokenizer_digest,
            quantization: "none",
            operations: ["generate"],
            routes: ["code", "creative_code"],
            contextTokens: 128,
            maxOutputTokens: 16,
            imageTokens: null,
            maxClassification: "public",
            enabled: true,
            rights: {
              license: "LicenseRef-synthetic",
              status: "verified",
              permittedPurposes: ["fixture"],
              basis: null,
              expiresAt: null,
            },
          },
        ],
        routes: ["code", "creative_code"].map((route) => ({
          route: route as "code" | "creative_code",
          models: [IDENTITY.model_id],
          fallback: false,
        })),
        policy: ({ project, purpose, operation, resource, classification }) => ({
          allow:
            project === "synthetic" &&
            purpose === "fixture" &&
            operation === "model.invoke" &&
            resource === `model:${IDENTITY.model_id}` &&
            classification === "public" &&
            Date.now() < expiresAt,
          reason: "fixture_profile",
          policyVersion: "fixture-v1",
        }),
      });
      const result = await gateway.run(
        {
          project: "synthetic",
          principal: { id: "operator", role: "reader" },
          classification: "public",
          purpose: "fixture",
          route: task === "palette" ? "creative_code" : "code",
          input: { operation: "generate", messages: [{ role: "user", content: task }] },
          contextLimit: 128,
          deadlineMs: 2_500,
          budget: { maxAttempts: 1, maxOutputTokens: 16 },
        },
        signal,
      );
      if (result.output.kind !== "text") throw new Error("unexpected fixture output");
      return {
        text: result.output.text,
        tokens: result.usage.outputTokens,
        timing: result.timing,
        evidence: { requestId, ...IDENTITY, launchIdentity: launch.id, reaped: true },
      };
    },
  });
}
