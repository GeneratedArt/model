export interface Limits {
  wallMs: number;
  memoryBytes: number;
  pids: number;
  cpus: number;
  stdioBytes: number;
  scratchBytes: number;
  outputBytes: number;
  inputBytes: number;
  inputFiles: number;
}
export interface Profile {
  toolchain: string;
  arguments: string[];
  maxEntries: number;
  limits: Limits;
}

/** A job names an approved profile. It cannot supply a command line. */
export interface Job {
  schema: "generatedart.job/v1";
  jobId: string;
  profile: string;
  entries: string[];
  artifacts: { path: string; maxBytes: number; format: "utf8" | "json" | "bytes" }[];
  /** May only lower the profile's limits. */
  limits?: Partial<Pick<Limits, "wallMs" | "memoryBytes" | "stdioBytes" | "pids">>;
}

/**
 * Only COMPLETED carries evidence. COMPLETED with a non-zero exit code is a
 * valid observation, for example a failing test.
 */
export type RunOutcome =
  | "COMPLETED"
  | "BLOCKED"
  | "DENIED"
  | "REJECTED"
  | "TIMEOUT"
  | "CANCELLED"
  | "OOM_KILLED"
  | "PID_LIMIT"
  | "OUTPUT_LIMIT"
  | "WATCHDOG_LOST"
  | "ARTIFACT_REJECTED"
  | "RUNNER_ERROR"
  | "CLEANUP_FAILED";

export interface ResourceReadback {
  readonly memoryBytes: number;
  readonly memoryWithSwapBytes: number;
  readonly cpus: number;
  readonly pids: number;
  readonly peakMemoryBytes: number | null;
}

export interface RunReceipt {
  schema: "generatedart.runner-receipt/v1";
  outcome: RunOutcome;
  /** Member of a closed list, or null. Never text from the job. */
  reason: string | null;
  exitCode: number | null;
  profile: string | null;
  isolation: "none" | "container";
  capabilityDigest: string;
  policyDecision: string;
  policyDigest: string;
  jobDigest: string | null;
  inputDigest: string | null;
  toolchainDigest: string | null;
  approvalDigest: string | null;
  resourceReadback: ResourceReadback | null;
  limits: Limits | null;
  wallMs: number;
  stdout: { bytes: number; sha256: string } | null;
  stderr: { bytes: number; sha256: string } | null;
  artifacts: { path: string; bytes: number; sha256: string }[];
  undeclaredFiles: number;
  survivors: number;
  clean: boolean;
}

export interface RunResult {
  receipt: RunReceipt;
  /** Present only when the outcome is COMPLETED. */
  evidence: { stdout: Buffer; stderr: Buffer; artifacts: Map<string, Buffer> } | null;
}
