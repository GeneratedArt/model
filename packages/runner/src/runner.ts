import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import {
  checkExecutionApproval,
  closed,
  digestOf,
  evaluate,
  int,
  list,
  loadPolicy,
  oneOf,
  safeRelativePath,
  sha256,
  str,
  type ExecutionApproval,
  type ExecutionUse,
  type LoadedPolicy,
  type ReceiptLog,
  type TrustedContext,
} from "@generatedart/security-policy";
import { probe, type Capability } from "./capability.ts";
import {
  Engine,
  HOST_ENV,
  matchesToolchain,
  type ContainerResult,
  type Toolchain,
} from "./engine.ts";
import { installRuntimeBundle, matchesBundle, type RuntimeBundlePin } from "./bundles.ts";
import { isX64Kernel, NATIVE_PROFILES } from "./native-profiles.ts";
import { ociPolicy } from "./oci.ts";
import { InputRejected, readRegular, snapshotInput } from "./input.ts";
import type {
  Job,
  Limits,
  Profile,
  ResourceReadback,
  RunOutcome,
  RunReceipt,
  RunResult,
} from "./types.ts";

interface ProfileFile {
  toolchains: Record<string, { sha256: string; source: string }>;
  profiles: Record<string, Profile>;
}
const profileFile = JSON.parse(
  readFileSync(new URL("../profiles.json", import.meta.url), "utf8"),
) as ProfileFile;
for (const profile of Object.values(profileFile.profiles)) {
  Object.freeze(profile.arguments);
  Object.freeze(profile.limits);
  Object.freeze(profile);
}
for (const toolchain of Object.values(profileFile.toolchains)) Object.freeze(toolchain);
export const PROFILES = Object.freeze({
  profiles: Object.freeze({ ...profileFile.profiles, ...NATIVE_PROFILES }),
  toolchains: Object.freeze(profileFile.toolchains),
});

const jobShape = closed({
  schema: oneOf("generatedart.job/v1"),
  jobId: str(/^[a-z0-9][a-z0-9-]{0,63}$/),
  profile: str(undefined, 64),
  entries: list(str(undefined, 400), 200),
  artifacts: list(
    closed({ path: str(undefined, 400), maxBytes: int(1), format: oneOf("utf8", "json", "bytes") }),
    100,
  ),
  "limits?": closed({
    "wallMs?": int(100),
    "memoryBytes?": int(32 * 1024 * 1024),
    "stdioBytes?": int(1),
    "pids?": int(8),
  }),
});

export interface RunnerOptions {
  stateDir?: string;
  /** Path to the pinned Node binary. Any other build is refused. */
  nodePath?: string;
  /** Reviewed CPU toolchains. Missing or unmatched material blocks the profile. */
  runtimeBundles?: Readonly<Record<string, RuntimeBundlePin>>;
  /** Enable when a host delegates any legacy Node operation to a proposal. */
  requireBoundApproval?: boolean;
  policy?: LoadedPolicy;
  log?: ReceiptLog;
}

/** Host facts for the policy check. The runner fills in isolation itself. */
export type RunContext = Omit<TrustedContext, "isolation">;

/** The host reads the current approval on every crossing. A missing record revokes the run. */
export type CurrentExecutionApproval = () => { approval: ExecutionApproval; now: number } | null;

export function verifyResourceReadback(
  result: Pick<
    ContainerResult,
    "memoryLimit" | "swapLimit" | "cpuLimit" | "pidsLimit" | "peakMemoryBytes"
  >,
  limits: Limits,
): ResourceReadback | null {
  // The supported Linux x64 host accounts memory in 4 KiB pages.
  const accountedMemory = Math.floor(limits.memoryBytes / 4096) * 4096;
  if (
    result.memoryLimit !== accountedMemory ||
    result.swapLimit !== accountedMemory ||
    result.cpuLimit !== limits.cpus ||
    result.pidsLimit !== limits.pids
  )
    return null;
  return {
    memoryBytes: result.memoryLimit,
    memoryWithSwapBytes: result.swapLimit,
    cpus: result.cpuLimit,
    pids: result.pidsLimit,
    peakMemoryBytes: result.peakMemoryBytes,
  };
}

export class Runner {
  readonly #engine: Engine | null;
  readonly #toolchain: Toolchain | null;
  readonly #policy: LoadedPolicy;
  readonly #log: ReceiptLog | undefined;
  readonly #capability: Capability;
  readonly #completed = new WeakMap<RunResult, string>();
  readonly #bundles: Readonly<Record<string, RuntimeBundlePin>>;
  readonly #requireBoundApproval: boolean;

  get capability(): Capability {
    return this.#capability;
  }

  /** Descriptive material for a host to review and independently approve. */
  get identity(): { policyDigest: string; toolchainDigest: string | null } {
    return this.identityFor("node-script");
  }

  identityFor(profileId: string): { policyDigest: string; toolchainDigest: string | null } {
    const profile = Object.hasOwn(PROFILES.profiles, profileId)
      ? PROFILES.profiles[profileId]
      : undefined;
    const native = Object.hasOwn(NATIVE_PROFILES, profileId)
      ? NATIVE_PROFILES[profileId]
      : undefined;
    const bytes = native ? this.#bundles[profileId]?.digest : this.#toolchain?.filesDigest;
    return {
      policyDigest: this.#policy.digest,
      toolchainDigest:
        profile && bytes
          ? digestOf({
              bytes,
              profileId,
              profile,
              oci: ociPolicy(profile.limits, native?.executable),
            })
          : null,
    };
  }

  private constructor(
    engine: Engine | null,
    toolchain: Toolchain | null,
    capability: Capability,
    opts: RunnerOptions,
  ) {
    this.#engine = engine;
    this.#toolchain = toolchain;
    this.#capability = Object.freeze({
      ...capability,
      checks: Object.freeze({ ...capability.checks }),
    });
    this.#policy = opts.policy ?? loadPolicy();
    this.#log = opts.log;
    this.#bundles = structuredClone(opts.runtimeBundles ?? {});
    this.#requireBoundApproval = opts.requireBoundApproval ?? false;
  }

  static async create(opts: RunnerOptions = {}): Promise<Runner> {
    let engine: Engine | null = null;
    let toolchain: Toolchain | null = null;
    const hostSupported = process.platform === "linux" && process.arch === "x64";
    const hostPrivilege = process.getuid?.() === 0;
    const runcInstalled =
      hostSupported &&
      spawnSync("runc", ["--version"], { env: HOST_ENV, stdio: "ignore", timeout: 5000 }).status ===
        0;
    const hostChecks = { hostSupported, runcInstalled, hostPrivilege };
    try {
      const usable = Object.values(hostChecks).every(Boolean);
      if (usable) {
        engine = new Engine(opts.stateDir ?? "/run/generatedart-runner");
        const pin = PROFILES.toolchains["node-22.24.0-linux-x64"]?.sha256;
        if (pin === undefined) throw new Error("toolchain pin is missing");
        toolchain = engine.installToolchain(
          opts.nodePath ?? process.env["GART_RUNNER_NODE"] ?? process.execPath,
          pin,
        );
      }
    } catch {
      engine = null;
    }
    return new Runner(engine, toolchain, await probe(engine, toolchain, hostChecks), opts);
  }

  /**
   * Verifies an in-process observation from this runner and the exact returned
   * bytes. A JSON receipt is useful for audit but cannot be replayed as authority.
   */
  verifies(result: RunResult): boolean {
    const recorded = this.#completed.get(result);
    if (!recorded || !result.evidence) return false;
    const { receipt, evidence } = result;
    const matches = (bytes: Buffer, item: { bytes: number; sha256: string } | null) =>
      item !== null && bytes.length === item.bytes && sha256(bytes) === item.sha256;
    try {
      return (
        digestOf(receipt) === recorded &&
        matches(evidence.stdout, receipt.stdout) &&
        matches(evidence.stderr, receipt.stderr) &&
        evidence.artifacts.size === receipt.artifacts.length &&
        receipt.artifacts.every(({ path, bytes, sha256 }) => {
          const content = evidence.artifacts.get(path);
          return content !== undefined && matches(content, { bytes, sha256 });
        })
      );
    } catch {
      return false;
    }
  }

  async run(
    rawJob: unknown,
    inputDir: string,
    ctx: RunContext,
    cancel?: AbortSignal,
  ): Promise<RunResult> {
    return this.#run(rawJob, inputDir, ctx, cancel);
  }

  runBound(
    rawJob: unknown,
    inputDir: string,
    ctx: RunContext,
    current: CurrentExecutionApproval,
    cancel?: AbortSignal,
  ): Promise<RunResult> {
    return this.#run(
      rawJob,
      inputDir,
      ctx,
      cancel,
      typeof current === "function" ? current : () => null,
    );
  }

  async #run(
    rawJob: unknown,
    inputDir: string,
    ctx: RunContext,
    cancel?: AbortSignal,
    current?: CurrentExecutionApproval,
  ): Promise<RunResult> {
    const receipt: RunReceipt = {
      schema: "generatedart.runner-receipt/v1",
      outcome: "REJECTED",
      reason: null,
      exitCode: null,
      profile: null,
      isolation: this.#capability.level,
      capabilityDigest: this.#capability.digest,
      policyDecision: "NOT_EVALUATED",
      policyDigest: this.#policy.digest,
      jobDigest: null,
      inputDigest: null,
      toolchainDigest: null,
      approvalDigest: null,
      resourceReadback: null,
      limits: null,
      wallMs: 0,
      stdout: null,
      stderr: null,
      artifacts: [],
      undeclaredFiles: 0,
      survivors: 0,
      clean: true,
    };
    const end = (outcome: RunOutcome, reason: string | null = null): RunResult => ({
      receipt: { ...receipt, outcome, reason },
      evidence: null,
    });

    // Shape and allowlist first, so a bad request fails before anything starts.
    if (jobShape(rawJob, "job")) return end("REJECTED", "JOB_SCHEMA");
    // Prevent later caller edits from changing artifact requests while the engine is running.
    let job: Job;
    try {
      job = structuredClone(rawJob) as Job;
      if (jobShape(job, "job")) return end("REJECTED", "JOB_SCHEMA");
    } catch {
      return end("REJECTED", "JOB_SCHEMA");
    }
    const profile = Object.hasOwn(PROFILES.profiles, job.profile)
      ? PROFILES.profiles[job.profile]
      : undefined;
    if (!profile) return end("REJECTED", "PROFILE_NOT_APPROVED");
    const native = Object.hasOwn(NATIVE_PROFILES, job.profile)
      ? NATIVE_PROFILES[job.profile]
      : undefined;
    receipt.profile = job.profile;
    if (job.entries.length === 0 || job.entries.length > profile.maxEntries)
      return end("REJECTED", "ENTRY_COUNT");
    if (native && job.entries[0] !== native.entry) return end("REJECTED", "PROFILE_ENTRY");
    if (current === undefined && (native || this.#requireBoundApproval))
      return end("DENIED", "EXECUTION_APPROVAL_UNAVAILABLE");
    for (const p of [...job.entries, ...job.artifacts.map((a) => a.path)]) {
      if (safeRelativePath(p) === null || p.startsWith("-")) return end("REJECTED", "BAD_PATH");
    }
    // `node --test` expands patterns, and could then run a file nobody approved.
    if (profile.arguments.includes("--test") && job.entries.some((e) => /[[\]{}()!+@]/.test(e)))
      return end("REJECTED", "ENTRY_IS_PATTERN");
    if (new Set(job.artifacts.map((a) => a.path)).size !== job.artifacts.length)
      return end("REJECTED", "DUPLICATE_ARTIFACT");
    const limits: Limits = { ...profile.limits };
    for (const [key, value] of Object.entries(job.limits ?? {}) as [keyof Limits, number][]) {
      if (value > limits[key]) return end("REJECTED", "LIMIT_RAISED");
      limits[key] = value;
    }
    receipt.limits = limits;
    receipt.jobDigest = digestOf(job);
    const use: ExecutionUse = {
      project: ctx.project,
      jobDigest: receipt.jobDigest,
      policyDigest: this.#policy.digest,
    };
    let lastAt = ctx.now;
    const check = (bindings: ExecutionUse) => {
      if (current === undefined) return null;
      try {
        const latest = current();
        if (latest === null || latest.now < lastAt) return "EXECUTION_APPROVAL_UNAVAILABLE";
        const decision = checkExecutionApproval(latest.approval, bindings, latest.now);
        lastAt = latest.now;
        if (decision.digest === null) return decision.reason;
        if (receipt.approvalDigest !== null && receipt.approvalDigest !== decision.digest)
          return "EXECUTION_APPROVAL_CHANGED";
        receipt.approvalDigest = decision.digest;
        return null;
      } catch {
        return "EXECUTION_APPROVAL_UNAVAILABLE";
      }
    };
    const refusal = check(use);
    if (refusal !== null) return end("DENIED", refusal);

    const request = {
      tool: "runner.execute",
      operation: "execute",
      resource: {
        type: "engineering-job",
        project: ctx.project,
        id: job.jobId,
        classification: ctx.resourceClassification ?? "unlabelled",
      },
    };
    const trusted: TrustedContext = {
      ...ctx,
      isolation: { level: this.#capability.level, gpu: false },
    };
    const decision = evaluate(this.#policy, request, trusted);
    this.#log?.append(request, trusted, decision);
    receipt.policyDecision = decision.reason;
    if (this.#capability.status !== "AVAILABLE" || !this.#engine || !this.#toolchain)
      return end("BLOCKED", this.#capability.blockedBy);
    if (decision.effect !== "allow") return end("DENIED", decision.reason);
    if (cancel?.aborted) return end("CANCELLED");
    const nodeToolchain = this.#toolchain;
    const identity = this.identityFor(job.profile);
    if (identity.toolchainDigest === null) return end("BLOCKED", "RUNTIME_BUNDLE_MISSING");
    receipt.toolchainDigest = identity.toolchainDigest;

    const engine = this.#engine;
    let workspace;
    try {
      workspace = engine.createWorkspace(limits.outputBytes);
    } catch {
      return end("RUNNER_ERROR", "WORKSPACE");
    }
    let result: RunResult;
    let runtimeError = false;
    const pin = native ? this.#bundles[job.profile] : undefined;
    try {
      const snapshot = snapshotInput(inputDir, workspace.input, limits);
      receipt.inputDigest = snapshot.digest;
      if (!job.entries.every((e) => snapshot.files.has(e)))
        throw new InputRejected("ENTRY_MISSING");
      const binding: ExecutionUse = {
        ...use,
        inputDigest: snapshot.digest,
        toolchainDigest: receipt.toolchainDigest,
      };
      const before = check(binding);
      if (before !== null) result = end("DENIED", before);
      else if (cancel?.aborted) result = end("CANCELLED");
      else if (!native && !matchesToolchain(nodeToolchain))
        result = end("BLOCKED", "TOOLCHAIN_CHANGED");
      else {
        let bundle;
        if (native && pin) {
          runtimeError = true;
          bundle = installRuntimeBundle(workspace.dir, pin, native.executable);
          runtimeError = false;
        }
        // Only a separately approved native kernel is executable from the input mount.
        const executeInput = native?.executable === null;
        if (executeInput) {
          const path = join(workspace.input, "kernel");
          if (!isX64Kernel(readRegular(path, limits.inputBytes)))
            throw new InputRejected("KERNEL_FORMAT");
          chmodSync(path, 0o555);
        }
        const command =
          native && bundle
            ? {
                executable: native.executable ?? "/input/kernel",
                directory: bundle.directory,
                roots: bundle.roots,
                executeInput,
              }
            : undefined;
        const argv = [
          ...profile.arguments,
          ...(executeInput ? [] : job.entries.map((e) => `/input/${e}`)),
          ...(native?.trailingArguments ?? []),
        ];
        const nowRefused = () =>
          check(binding) ??
          (evaluate(this.#policy, request, { ...trusted, now: lastAt }).effect === "allow"
            ? null
            : "EXECUTION_POLICY_REVOKED");
        let revoked = nowRefused();
        if (revoked !== null) throw new InputRejected(revoked);
        const lease = new AbortController();
        const signal = cancel ? AbortSignal.any([cancel, lease.signal]) : lease.signal;
        const timer =
          current &&
          setInterval(() => {
            revoked ??= nowRefused();
            if (revoked !== null) lease.abort();
          }, 100);
        let r: ContainerResult;
        try {
          r = await engine.run(workspace, nodeToolchain, argv, limits, signal, command);
        } finally {
          if (timer !== undefined) clearInterval(timer);
        }
        revoked ??= nowRefused();
        receipt.resourceReadback = verifyResourceReadback(r, limits);
        receipt.wallMs = r.wallMs;
        receipt.survivors = r.survivors;
        receipt.exitCode = r.stop || revoked !== null ? null : r.exitCode;
        if (r.survivors > 0) receipt.clean = false;
        if (r.survivors > 0) result = end("CLEANUP_FAILED", "SURVIVING_PROCESS");
        else if (revoked !== null) result = end("DENIED", revoked);
        else if (r.stop) result = end(r.stop);
        else if (bundle && !matchesBundle(bundle)) result = end("BLOCKED", "TOOLCHAIN_CHANGED");
        else if (Number.isNaN(r.oomKills) || Number.isNaN(r.pidLimitHits) || r.exitCode === null)
          result = end("RUNNER_ERROR", "NO_CONTAINER_STATE");
        else if (r.oomKills > 0) result = end("OOM_KILLED");
        else if (r.pidLimitHits > 0) result = end("PID_LIMIT");
        else if (receipt.resourceReadback === null) result = end("BLOCKED", "LIMIT_READBACK");
        else {
          const collected = collectArtifacts(workspace.output, job, limits.outputBytes);
          receipt.undeclaredFiles = collected.undeclared;
          if (collected.problem) result = end("ARTIFACT_REJECTED", collected.problem);
          else {
            receipt.stdout = { bytes: r.stdout.length, sha256: sha256(r.stdout) };
            receipt.stderr = { bytes: r.stderr.length, sha256: sha256(r.stderr) };
            receipt.artifacts = [...collected.files].map(([path, data]) => ({
              path,
              bytes: data.length,
              sha256: sha256(data),
            }));
            result = {
              receipt: { ...receipt, outcome: "COMPLETED" },
              evidence: { stdout: r.stdout, stderr: r.stderr, artifacts: collected.files },
            };
          }
        }
      }
    } catch (err) {
      if (runtimeError) result = end("BLOCKED", "RUNTIME_BUNDLE_INVALID");
      else if (err instanceof InputRejected)
        result = end(err.reason.startsWith("EXECUTION_") ? "DENIED" : "REJECTED", err.reason);
      else result = end("RUNNER_ERROR", "INTERNAL");
    }
    let cleaned = false;
    try {
      cleaned = engine.destroyWorkspace(workspace);
    } catch {
      // A host teardown error must never release evidence.
    }
    if (!cleaned) {
      receipt.clean = false;
      // Evidence from a job that could not be cleaned up is not released.
      return end("CLEANUP_FAILED", "WORKSPACE_REMAINS");
    }
    if (result.receipt.outcome === "COMPLETED") {
      const publication = check({
        ...use,
        ...(receipt.inputDigest === null ? {} : { inputDigest: receipt.inputDigest }),
        toolchainDigest: receipt.toolchainDigest,
      });
      const finalPolicy = evaluate(this.#policy, request, { ...trusted, now: lastAt });
      const changed = !native && !matchesToolchain(nodeToolchain);
      if (publication !== null || finalPolicy.effect !== "allow" || cancel?.aborted || changed) {
        receipt.exitCode = null;
        receipt.stdout = null;
        receipt.stderr = null;
        receipt.artifacts = [];
        if (publication !== null) return end("DENIED", publication);
        if (finalPolicy.effect !== "allow") return end("DENIED", finalPolicy.reason);
        return cancel?.aborted ? end("CANCELLED") : end("BLOCKED", "TOOLCHAIN_CHANGED");
      }
      this.#completed.set(result, digestOf(result.receipt));
    }
    return result;
  }
}

/** Runs after every process in the container is gone, so nothing can race it. */
function collectArtifacts(
  root: string,
  job: Job,
  maxTotal: number,
): { files: Map<string, Buffer>; undeclared: number; problem: string | null } {
  const files = new Map<string, Buffer>();
  const declared = new Set(job.artifacts.map((a) => a.path));
  let undeclared = 0;
  let left = maxTotal;
  const walk = (relative: string, depth: number) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory() && depth < 32) walk(path, depth + 1);
      else if (!declared.has(path)) undeclared++;
    }
  };
  walk("", 0);
  for (const a of job.artifacts) {
    const path = join(root, a.path);
    for (let dir = dirname(path); dir.length > root.length; dir = dirname(dir)) {
      if (!existsSync(dir)) return { files, undeclared, problem: "ARTIFACT_MISSING" };
      if (!lstatSync(dir).isDirectory())
        return { files, undeclared, problem: "ARTIFACT_NOT_A_FILE" };
    }
    if (!lstatSync(path, { throwIfNoEntry: false }))
      return { files, undeclared, problem: "ARTIFACT_MISSING" };
    let data: Buffer;
    try {
      data = readRegular(path, Math.min(a.maxBytes, left));
      left -= data.length;
    } catch (err) {
      return {
        files,
        undeclared,
        problem:
          (err as InputRejected).reason === "TOO_LARGE"
            ? "ARTIFACT_TOO_LARGE"
            : "ARTIFACT_NOT_A_FILE",
      };
    }
    if (a.format !== "bytes") {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
        if (a.format === "json") JSON.parse(text);
      } catch {
        return { files, undeclared, problem: "ARTIFACT_FORMAT" };
      }
    }
    files.set(a.path, data);
  }
  return { files, undeclared, problem: null };
}
