import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digestOf, closed, int, list, oneOf, str } from "../../../security/policy/src/index.ts";
import type { Invocation } from "../../../native/contracts/v1/frames.mjs";
import {
  AdapterError,
  Gateway,
  GatewayError,
  systemClock,
  type ModelAdapter,
} from "../../../packages/gateway/src/index.ts";
import { runAdmitted } from "../../../packages/device-admission/src/index.ts";
import {
  exchange,
  readSupervisor,
  type Reply,
  type ShutdownReport,
  type SupervisorReadback,
} from "./exchange.ts";
import { paletteEvent, palettePrompt, PALETTE_TOOL } from "./proposal.ts";
import { hardware } from "./hardware.ts";
import { fixtureBroker } from "./runtime.ts";

const routes = ["reasoning", "code", "creative_code"] as const;
const hash = /^[a-f0-9]{64}$/u;
const id = /^[A-Za-z0-9_.-]{1,128}$/u;
const path = /^\/.+/u;
const binarySchema = closed({ path: str(path), digest: str(hash) });
const MiB = 1024 * 1024;
const normalized = closed({
  schema: oneOf("generatedart.cpu-gguf-approval/v1"),
  project: str(id),
  expiresAtMs: int(1),
  hostDigest: str(hash),
  python: binarySchema,
  supervisor: binarySchema,
  workerSourceDigest: str(hash),
  runtimeVersion: str(id),
  runtimeDigest: str(hash),
  artifact: closed({
    path: str(path),
    modelId: str(id),
    family: str(id),
    revision: str(id),
    weightsDigest: str(hash),
    tokenizerDigest: str(hash),
    quantization: str(id),
    license: str(id),
    licenseFile: str(path),
    licenseDigest: str(hash),
    purposes: list(oneOf("local-inference"), 1),
  }),
  routes: list(oneOf(...routes), routes.length),
  contextTokens: int(1, 4096),
  maxOutputTokens: int(1, 512),
  memoryBytes: int(512 * MiB, 16384 * MiB),
  // Conservative host reserve along with the address-space ceiling.
  renderHeadroomBytes: int(0, 16384 * MiB),
  wallMs: int(1000, 300_000),
  // The only structured operation is a JSON palette proposal validated by the gateway.
  tokenizerFormat: oneOf("gguf-embedded"),
  decoding: oneOf("greedy-raw-text"),
  modalities: list(oneOf("text"), 1),
  toolCalling: oneOf("unsupported", "palette-json"),
});

type Route = (typeof routes)[number];
export interface NeuralApproval {
  schema: "generatedart.cpu-gguf-approval/v1";
  project: string;
  expiresAtMs: number;
  hostDigest: string;
  python: { path: string; digest: string };
  supervisor: { path: string; digest: string };
  workerSourceDigest: string;
  runtimeVersion: string;
  runtimeDigest: string;
  artifact: {
    path: string;
    modelId: string;
    family: string;
    revision: string;
    weightsDigest: string;
    tokenizerDigest: string;
    quantization: string;
    license: string;
    licenseFile: string;
    licenseDigest: string;
    purposes: "local-inference"[];
  };
  routes: Route[];
  contextTokens: number;
  maxOutputTokens: number;
  memoryBytes: number;
  renderHeadroomBytes: number;
  wallMs: number;
  tokenizerFormat: "gguf-embedded";
  decoding: "greedy-raw-text";
  modalities: "text"[];
  toolCalling: "unsupported" | "palette-json";
}

type Refusal =
  | "approval_invalid"
  | "approval_changed"
  | "approval_expired"
  | "host_mismatch"
  | "host_unsupported"
  | "installation_mismatch"
  | "runtime_unavailable"
  | "artifact_mismatch"
  | "preflight_unconfirmed"
  | "isolation_unavailable"
  | "memory_unavailable"
  | "memory_insufficient";

export function approveNeural(raw: unknown, now: number): NeuralApproval | null {
  if (!Number.isSafeInteger(now) || normalized(raw, "approval")) return null;
  const approval = raw as NeuralApproval;
  if (
    approval.artifact.purposes.length !== 1 ||
    approval.modalities.length !== 1 ||
    approval.routes.length === 0 ||
    new Set(approval.routes).size !== approval.routes.length ||
    approval.artifact.weightsDigest !== approval.artifact.tokenizerDigest ||
    approval.contextTokens <= approval.maxOutputTokens
  )
    return null;
  return approval;
}

const WORKER = fileURLToPath(new URL("../../../native/python/runtime/worker.py", import.meta.url));
const sources = [
  "../../../native/python/runtime/worker.py",
  "../../../native/python/runtime/llama_adapter.py",
  "../../../native/python/runtime/fixture_adapter.py",
  "../../../native/contracts/v1/frames.py",
  "../../../native/contracts/v1/frame.schema.json",
];

function readLocal(file: string, limit: number, ownerOnly = false) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (
      !before.isFile() ||
      before.size > BigInt(limit) ||
      (ownerOnly &&
        (before.uid !== BigInt(process.getuid?.() ?? -1) || (before.mode & 0o077n) !== 0n))
    )
      throw new Error("file_outside_profile");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let at = 0;
    while (at < buffer.length) {
      const length = readSync(fd, buffer, at, buffer.length - at, null);
      if (length === 0) break;
      at += length;
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      at !== Number(before.size) ||
      after.ctimeNs !== before.ctimeNs ||
      after.mtimeNs !== before.mtimeNs
    )
      throw new Error("changed_file");
    return buffer.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

const checksum = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

export function neuralHostIdentity() {
  const hostId = checksum(readFileSync("/etc/machine-id"));
  const workerSourceDigest = checksum(
    Buffer.from(
      JSON.stringify(
        sources.map((file) =>
          checksum(readLocal(fileURLToPath(new URL(file, import.meta.url)), 128 * 1024)),
        ),
      ),
    ),
  );
  return { hostDigest: hostId, workerSourceDigest };
}

function privatePath(file: string): string {
  if (!isAbsolute(file) || resolve(file) !== realpathSync(file))
    throw new Error("noncanonical_path");
  const check = spawnSync("git", ["-C", dirname(file), "rev-parse", "--show-toplevel"], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
    timeout: 1000,
    encoding: "utf8",
  });
  // An inaccessible repository is also ambiguous. Require Git's explicit outside-worktree result.
  if (check.status !== 128 || !check.stderr.includes("not a git repository"))
    throw new Error("private_path_required");
  return file;
}

function neuralArgs(grant: NeuralApproval, namespace: string, wallMs: number, checkOnly = false) {
  return [
    checkOnly ? "--gguf-check" : "--gguf",
    grant.artifact.path,
    namespace,
    grant.runtimeVersion,
    grant.runtimeDigest,
    String(grant.memoryBytes),
    String(wallMs),
    ...(checkOnly ? [grant.artifact.weightsDigest] : []),
  ];
}

const issued = new WeakMap<object, { profile: string; approval: NeuralApproval }>();

function readApproval(profile: string): unknown {
  return JSON.parse(readLocal(privatePath(profile), 8192, true).toString()) as unknown;
}

function currentApproval(profile: string, digest: string) {
  try {
    return digestOf(readApproval(profile)) === digest;
  } catch {
    return false;
  }
}

export function inspectNeural(
  profile: string,
  now = Date.now(),
):
  | { status: "BLOCKED"; reason: Refusal }
  | {
      status: "PREFLIGHT_READY";
      approval: NeuralApproval;
      approvalDigest: string;
      namespace: string;
      artifactBytes: number;
    } {
  const deny = (reason: Refusal) => ({ status: "BLOCKED" as const, reason });
  let approval: NeuralApproval | null;
  try {
    approval = approveNeural(readApproval(profile), now);
  } catch {
    return deny("approval_invalid");
  }
  if (!approval) return deny("approval_invalid");
  if (now >= approval.expiresAtMs) return deny("approval_expired");
  const host = hardware();
  if (host.platform !== "linux" || host.arch !== "x64") return deny("host_unsupported");
  let namespace: string;
  try {
    const identity = neuralHostIdentity();
    if (identity.hostDigest !== approval.hostDigest) return deny("host_mismatch");
    if (
      identity.workerSourceDigest !== approval.workerSourceDigest ||
      checksum(readLocal(approval.python.path, 64 * MiB)) !== approval.python.digest ||
      checksum(readLocal(approval.supervisor.path, 64 * MiB)) !== approval.supervisor.digest ||
      checksum(readLocal(privatePath(approval.artifact.licenseFile), 1 * MiB)) !==
        approval.artifact.licenseDigest ||
      !statSync(privatePath(approval.artifact.path)).isFile()
    )
      return deny("installation_mismatch");
    namespace = readlinkSync("/proc/self/ns/net");
  } catch {
    return deny("installation_mismatch");
  }
  const offline = spawnSync(
    "/usr/bin/unshare",
    ["--user", "--map-root-user", "--net", "--", "/usr/bin/true"],
    {
      env: {},
      timeout: 2000,
      stdio: "ignore",
    },
  );
  if (offline.status !== 0) return deny("isolation_unavailable");
  if (host.freeBytes === null) return deny("memory_unavailable");
  if (host.freeBytes < approval.memoryBytes + approval.renderHeadroomBytes)
    return deny("memory_insufficient");
  const budget = Math.min(approval.wallMs, approval.expiresAtMs - Date.now());
  if (budget < 1000) return deny("approval_expired");
  const runtime = spawnSync(
    approval.supervisor.path,
    [approval.python.path, WORKER, ...neuralArgs(approval, namespace, budget, true)],
    {
      env: {},
      timeout: budget + 1500,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024,
    },
  );
  if (runtime.status !== 0 || !readSupervisor(runtime.stderr, 0))
    return deny("preflight_unconfirmed");
  let artifactBytes: number;
  try {
    const reported = JSON.parse(runtime.stdout.toString("utf8")) as Record<string, unknown> | null;
    if (reported?.["status"] === "unavailable") return deny("runtime_unavailable");
    if (reported?.["status"] === "artifact_mismatch") return deny("artifact_mismatch");
    const bytes = reported?.["size_bytes"];
    if (
      reported?.["status"] !== "verified" ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 4 ||
      bytes > 8 * 1024 ** 3
    )
      return deny("preflight_unconfirmed");
    artifactBytes = bytes;
  } catch {
    return deny("preflight_unconfirmed");
  }
  if (Date.now() >= approval.expiresAtMs) return deny("approval_expired");
  const approvalDigest = digestOf(approval);
  if (!currentApproval(profile, approvalDigest)) return deny("approval_changed");
  const ready = Object.freeze({
    status: "PREFLIGHT_READY" as const,
    approval: structuredClone(approval),
    approvalDigest,
    namespace,
    artifactBytes,
  });
  issued.set(ready, { profile, approval });
  return ready;
}

type Ready = Extract<ReturnType<typeof inspectNeural>, { status: "PREFLIGHT_READY" }>;

export interface NativeObservation {
  requestId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  firstTokenMs: number | null;
  elapsedMs: number;
  supervisor: SupervisorReadback;
}

export function createNeuralGateway(
  ready: Ready,
  broker = fixtureBroker(),
  onNative?: (observation: NativeObservation) => void,
  onProvisionalText?: (text: string) => void,
  onLaunch?: (pending: Promise<ShutdownReport>) => void,
) {
  const trusted = issued.get(ready);
  if (!trusted) throw new GatewayError("policy_denied", "unverified_preflight");
  const { approval: grant, profile } = trusted;
  const { namespace } = ready;
  const current = () => currentApproval(profile, ready.approvalDigest);
  const sameInstallation = () => {
    try {
      return (
        grant.workerSourceDigest === neuralHostIdentity().workerSourceDigest &&
        checksum(readLocal(grant.python.path, 64 * MiB)) === grant.python.digest &&
        checksum(readLocal(grant.supervisor.path, 64 * MiB)) === grant.supervisor.digest &&
        checksum(readLocal(privatePath(grant.artifact.licenseFile), 1 * MiB)) ===
          grant.artifact.licenseDigest &&
        readlinkSync("/proc/self/ns/net") === namespace
      );
    } catch {
      return false;
    }
  };
  const model = grant.artifact;
  const paletteAllowed = grant.toolCalling === "palette-json";
  const reject = () => Promise.reject(new AdapterError("unavailable", "unsupported_operation"));
  const adapter: ModelAdapter = {
    id: "llama-cpp-cpu",
    hosting: "in_process",
    runtime: "llama.cpp",
    synthetic: false,
    concurrency: 1,
    countTokens: async () => null,
    embed: reject,
    rerank: reject,
    async *chat(chat, signal) {
      const propose = chat.tools.length !== 0;
      const user = chat.messages[0];
      if (
        !current() ||
        signal.aborted ||
        Date.now() >= grant.expiresAtMs ||
        chat.messages.length !== 1 ||
        user?.role !== "user" ||
        (propose &&
          (!paletteAllowed ||
            chat.tools.length !== 1 ||
            chat.tools[0]?.name !== PALETTE_TOOL.name)) ||
        chat.images.length !== 0 ||
        (chat.seed !== null && chat.seed !== 0) ||
        (chat.temperature !== null && chat.temperature !== 0)
      )
        throw new AdapterError("rejected", "unsupported_or_expired_profile");
      const requestId = randomUUID();
      const deadline = systemClock.now() + grant.wallMs;
      const result = await runAdmitted<{ reply: Reply; supervisor: SupervisorReadback | null }>(
        broker,
        {
          deviceId: "cpu",
          jobId: requestId,
          epoch: 1,
          kind: "system",
          modelDigest: model.weightsDigest,
          residentIdentity: null,
          residentBytes: 0,
          peakAdditionalBytes: grant.memoryBytes,
          renderReserveBytes: grant.renderHeadroomBytes,
          deadlineMs: deadline,
        },
        signal,
        async () => {
          if (
            !current() ||
            !sameInstallation() ||
            signal.aborted ||
            Date.now() >= grant.expiresAtMs
          )
            return {
              value: { reply: { state: "error", code: "unavailable" }, supervisor: null },
              teardown: "confirmed_stopped",
            };
          const timeout = Math.min(
            grant.wallMs,
            Math.floor(deadline - systemClock.now()),
            grant.expiresAtMs - Date.now(),
          );
          if (timeout < 1000)
            return {
              value: { reply: { state: "error", code: "deadline" }, supervisor: null },
              teardown: "confirmed_stopped",
            };
          const call: Invocation = {
            type: "invoke",
            protocol_version: 1,
            request_id: requestId,
            identity: {
              adapter_id: adapter.id,
              model_id: model.modelId,
              revision: model.revision,
              artifact_digest: model.weightsDigest,
              tokenizer_digest: model.tokenizerDigest,
            },
            operation: "generate",
            deadline_ms: timeout,
            context_limit: grant.contextTokens,
            max_output_tokens: chat.maxOutputTokens,
            messages: propose
              ? [{ role: "user", content: palettePrompt(user.content) }]
              : chat.messages,
          };
          const pending = exchange(
            {
              supervisor: grant.supervisor.path,
              python: grant.python.path,
              worker: WORKER,
              args: neuralArgs(grant, namespace, timeout),
            },
            call,
            signal,
            "observed",
            !propose && onProvisionalText
              ? (text) => {
                  if (signal.aborted || Date.now() >= grant.expiresAtMs || !current()) return false;
                  onProvisionalText(text);
                  return true;
                }
              : undefined,
          );
          onLaunch?.(pending.then(({ teardown, supervisor }) => ({ teardown, supervisor })));
          const execution = await pending;
          return {
            teardown: execution.teardown,
            value: { reply: execution.value, supervisor: execution.supervisor },
          };
        },
      );
      if (
        result.status !== "completed" ||
        !current() ||
        !sameInstallation() ||
        Date.now() >= grant.expiresAtMs
      )
        throw new AdapterError("interrupted", "inference_stopped");
      const { reply, supervisor } = result.value;
      if (reply.state === "error") {
        if (reply.code === "context_overflow")
          throw new GatewayError("context_overflow", "native_tokenizer_limit");
        throw new AdapterError("unavailable", reply.code);
      }
      if (result.teardown !== "confirmed_stopped" || !supervisor)
        throw new AdapterError("interrupted", "missing_supervisor_readback");
      const { chunks, result: receipt } = reply;
      const proposal = propose ? paletteEvent(chunks.join(""), receipt.finish) : null;
      onNative?.({
        requestId,
        inputTokens: receipt.usage.input_tokens,
        outputTokens: receipt.usage.output_tokens,
        firstTokenMs: receipt.latency.first_token_ms,
        elapsedMs: receipt.latency.elapsed_ms,
        supervisor,
      });

      if (proposal) yield proposal;
      else for (const text of chunks) yield { type: "text", text };
      yield {
        type: "usage",
        inputTokens: receipt.usage.input_tokens,
        outputTokens: receipt.usage.output_tokens,
      };
      yield { type: "done", finish: receipt.finish };
    },
  };
  return new Gateway({
    adapters: [adapter],
    tools: paletteAllowed ? [PALETTE_TOOL] : [],
    models: [
      {
        id: model.modelId,
        adapterId: adapter.id,
        runtimeName: model.modelId,
        revision: model.revision,
        weightsDigest: `sha256:${model.weightsDigest}`,
        tokenizer: model.tokenizerDigest,
        quantization: model.quantization,
        operations: paletteAllowed ? ["generate", "propose_tool"] : ["generate"],
        routes: grant.routes,
        contextTokens: grant.contextTokens,
        maxOutputTokens: grant.maxOutputTokens,
        imageTokens: null,
        maxClassification: "public",
        enabled: true,
        rights: {
          license: model.license,
          status: "verified",
          permittedPurposes: model.purposes,
          basis: `sha256:${model.licenseDigest}`,
          expiresAt: null,
        },
      },
    ],
    routes: grant.routes.map((route) => ({ route, models: [model.modelId], fallback: false })),
    localTrust: (query) =>
      query.adapterId === adapter.id &&
      query.runtime === adapter.runtime &&
      query.model.id === model.modelId &&
      query.model.revision === model.revision &&
      query.model.weightsDigest === `sha256:${model.weightsDigest}` &&
      query.model.tokenizer === model.tokenizerDigest &&
      query.model.quantization === model.quantization &&
      current() &&
      Date.now() < grant.expiresAtMs,
    policy: ({ project, purpose, operation, resource, classification }) => ({
      allow:
        current() &&
        project === grant.project &&
        purpose === "local-inference" &&
        ((operation === "model.invoke" && resource === `model:${model.modelId}`) ||
          (paletteAllowed &&
            operation === "tool.propose" &&
            resource === `tool:${PALETTE_TOOL.name}`)) &&
        classification === "public" &&
        Date.now() < grant.expiresAtMs,
      reason: "local_gguf_approval",
      policyVersion: "cpu-gguf-v1",
    }),
  });
}
