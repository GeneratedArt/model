import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { REVISION, isPatchPath } from "../../review/src/index.ts";

const LOG_LIMIT = 128 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
export interface JobIdentity {
  repository: string;
  testedSha: string;
  workflow: string;
  runId: number;
  attempt: number;
  jobId: number;
}

interface Job {
  identity: JobIdentity;
  conclusion: "failure" | "timed_out" | "cancelled" | "success" | null;
  /** From a trusted producer binding or null when the provider supplies no independent digest. */
  digest: string | null;
  evidenceClass: "synthetic" | "observed";
}

export interface DiagnosisHost {
  resolveJob(wanted: JobIdentity, signal: AbortSignal): Promise<Job | null>;
  readLog(job: JobIdentity, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null>;
  /** Validate a possible source location against the exact repository revision. */
  hasSource(job: JobIdentity, path: string, line: number): boolean;
}

const valid = (value: JobIdentity) =>
  Object.keys(value).sort().join() === "attempt,jobId,repository,runId,testedSha,workflow" &&
  value.repository === "GeneratedArt/model" &&
  REVISION.test(value.testedSha) &&
  /^\.github\/workflows\/[a-zA-Z0-9_-]+\.ya?ml$/u.test(value.workflow) &&
  [value.runId, value.attempt, value.jobId].every((n) => Number.isSafeInteger(n) && n > 0);

const patterns = {
  regression: /(?:^|\n)(?:.*?[ \t])?not ok [1-9]\d*\s*-|\bAssertionError\b/u,
  compilation: /\berror TS\d{3,5}:|\berror\[E\d{4}\]:/u,
  dependency: /\bERR_PNPM_OUTDATED_LOCKFILE\b|\bERR_MODULE_NOT_FOUND\b/u,
  infrastructure: /\bECONNRESET\b|\bETIMEDOUT\b|\bENOTFOUND\b/u,
} as const;

function bounded<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(new Error("diagnosis_aborted"));
    };
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(start)
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", abort);
      });
  });
}

/** Provides evidence for a diagnosis, never a successful CI gate or authority to run a command. */
export async function diagnoseCiFailure(
  want: JobIdentity,
  host: DiagnosisHost,
  signal?: AbortSignal,
) {
  const identity = structuredClone(want);
  const stop = (reason: string) => ({ status: "unavailable", reason }) as const;
  if (!valid(identity)) return stop("job-identity");
  const deadline = AbortSignal.timeout(10_000);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    lifetime.throwIfAborted();
    const found = await bounded(() => host.resolveJob(identity, lifetime), lifetime);
    if (
      !found ||
      !valid(found.identity) ||
      structuredDigest("ci-diagnosis-job/v1", found.identity) !==
        structuredDigest("ci-diagnosis-job/v1", identity) ||
      (found.digest !== null && !DIGEST.test(found.digest)) ||
      !["synthetic", "observed"].includes(found.evidenceClass)
    )
      return stop("attempt-unbound");
    const { conclusion, digest, evidenceClass } = found;
    if (conclusion !== "failure" && conclusion !== "timed_out" && conclusion !== "cancelled")
      return stop("no-failing-job");
    lifetime.throwIfAborted();
    const bytes = await bounded(() => host.readLog(identity, LOG_LIMIT, lifetime), lifetime);
    lifetime.throwIfAborted();
    if (bytes === null || bytes.length < 1 || bytes.length > LOG_LIMIT)
      return stop("log-unavailable");
    const artifact = sha256(bytes);
    if (digest !== null && artifact !== digest) return stop("log-digest-mismatch");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const categories = Object.entries(patterns)
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => name);
    const kind =
      conclusion === "timed_out" || conclusion === "cancelled"
        ? conclusion
        : categories.length === 1
          ? categories[0]
          : categories.length === 0
            ? "unknown"
            : "ambiguous";
    const frames: { path: string; line: number }[] = [];
    let examined = 0;
    for (const match of text.matchAll(
      /(?:^|[\s(])((?:apps|packages|labs|bench|native)\/[a-zA-Z0-9_/.-]{1,218}\.(?:ts|js|rs|py))[:(]([1-9]\d{0,6})/gu,
    )) {
      lifetime.throwIfAborted();
      if (++examined > 32) break;
      const path = match[1] ?? "";
      const line = Number(match[2]);
      if (
        isPatchPath(path) &&
        !frames.some((frame) => frame.path === path && frame.line === line) &&
        host.hasSource(identity, path, line)
      )
        frames.push({ path, line });
      if (frames.length === 8) break;
    }
    const data = {
      identity,
      artifact,
      kind,
      frames,
      evidenceClass,
      attribution: digest === null ? "provider-log-only" : "independently-bound-log",
    };
    return {
      status: "diagnosed",
      ...data,
      digest: structuredDigest("ci-diagnosis/v1", data),
    } as const;
  } catch {
    return stop(lifetime.aborted ? "cancelled-or-timeout" : "log-unavailable");
  }
}
