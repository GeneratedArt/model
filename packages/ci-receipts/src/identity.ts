import {
  closed,
  GIT_SHA,
  int,
  list,
  nullable,
  oneOf,
  SHA256,
  str,
} from "@generatedart/security-policy";
import { Reject } from "./reject.ts";
import { decodeUtf8, parseStrictJson } from "./strict-json.ts";

/** What we decided to look for, before looking. */
export interface Expectation {
  repository: string;
  repositoryId: number;
  workflowPath: string;
  runId: number;
  attempt: number;
  job: string;
  artifactName: string;
  /** Commit the run is attached to. */
  headSha: string;
  /** Commit actually checked out. For pull requests this is the merge commit. */
  testedSha: string;
  patchDigest: string;
  /** Digest of the fixtures and assertions that give a test its meaning. */
  oracleDigest: string;
  /** True when the job is allowed to fail without failing the workflow. */
  advisory: boolean;
}

/** Subset of provider API responses, read over an authenticated channel. */
export interface ProviderRecord {
  run: {
    id: number;
    repository: string;
    repositoryId: number;
    workflowPath: string;
    headSha: string;
    attempt: number;
    latestAttempt: number;
    status: string;
    conclusion: string | null;
    attemptStartedAt: number;
    attemptEndedAt: number;
  };
  artifact: {
    id: number;
    name: string;
    runId: number;
    headSha: string;
    digest: string | null;
    bytes: number;
    expired: boolean;
    createdAt: number;
    downloadUrl: string;
  };
}

export interface Manifest {
  schema: "generatedart.ci-manifest/v1";
  repository: string;
  repositoryId: number;
  workflowPath: string;
  runId: number;
  attempt: number;
  job: string;
  headSha: string;
  testedSha: string;
  patchDigest: string;
  oracleDigest: string;
  advisory: boolean;
  members: {
    path: string;
    bytes: number;
    sha256: string;
    format: "tap" | "foundry" | "playwright";
  }[];
}

const NAME = /^[A-Za-z0-9._/ -]{1,200}$/;
const providerShape = closed({
  run: closed({
    id: int(1),
    repository: str(NAME),
    repositoryId: int(1),
    workflowPath: str(NAME),
    headSha: str(GIT_SHA),
    attempt: int(1),
    latestAttempt: int(1),
    status: str(/^[a-z_]+$/),
    conclusion: nullable(str(/^[a-z_]+$/)),
    attemptStartedAt: int(),
    attemptEndedAt: int(),
  }),
  artifact: closed({
    id: int(1),
    name: str(NAME),
    runId: int(1),
    headSha: str(GIT_SHA),
    digest: nullable(str(undefined, 100)),
    bytes: int(),
    expired: (v, at) => (typeof v === "boolean" ? null : `${at}: expected boolean`),
    createdAt: int(),
    downloadUrl: str(undefined, 2000),
  }),
});
const manifestShape = closed({
  schema: oneOf("generatedart.ci-manifest/v1"),
  repository: str(NAME),
  repositoryId: int(1),
  workflowPath: str(NAME),
  runId: int(1),
  attempt: int(1),
  job: str(NAME),
  headSha: str(GIT_SHA),
  testedSha: str(GIT_SHA),
  patchDigest: str(SHA256),
  oracleDigest: str(SHA256),
  advisory: (v, at) => (typeof v === "boolean" ? null : `${at}: expected boolean`),
  members: list(
    closed({
      path: str(NAME),
      bytes: int(),
      sha256: str(SHA256),
      format: oneOf("tap", "foundry", "playwright"),
    }),
    50,
  ),
});

export function parseManifest(bytes: Uint8Array): Manifest {
  const value = parseStrictJson(decodeUtf8(bytes));
  const problem = manifestShape(value, "manifest");
  if (problem) throw new Reject("SCHEMA", problem);
  return value as Manifest;
}

/** Checked before any download. */
export function checkProvider(want: Expectation, got: ProviderRecord): void {
  if (providerShape(got, "provider")) throw new Reject("SCHEMA", "provider record");
  const { run, artifact } = got;
  if (
    run.id !== want.runId ||
    run.repository !== want.repository ||
    run.repositoryId !== want.repositoryId ||
    run.workflowPath !== want.workflowPath ||
    run.headSha !== want.headSha ||
    artifact.runId !== want.runId ||
    artifact.name !== want.artifactName ||
    artifact.headSha !== want.headSha
  )
    throw new Reject("ATTRIBUTION_MISMATCH", "provider");
  if (run.attempt !== want.attempt || run.latestAttempt !== want.attempt)
    throw new Reject("ATTEMPT_STALE");
  if (run.status !== "completed") throw new Reject("RUN_NOT_COMPLETE");
  // GitHub artifacts name a run and not an attempt. The creation time is the
  // only provider-side evidence of which attempt produced this one.
  if (artifact.createdAt < run.attemptStartedAt || artifact.createdAt > run.attemptEndedAt)
    throw new Reject("ATTEMPT_UNPROVEN");
  // Last, because an expired artifact of this attempt can still contradict stored evidence.
  if (artifact.expired) throw new Reject("ARTIFACT_EXPIRED");
}

/** The manifest is self-reported. It can only contradict, never vouch. */
export function checkManifest(want: Expectation, m: Manifest): void {
  if (m.attempt !== want.attempt) throw new Reject("ATTEMPT_STALE", "manifest");
  for (const k of [
    "repository",
    "repositoryId",
    "workflowPath",
    "runId",
    "job",
    "headSha",
    "testedSha",
    "advisory",
  ] as const) {
    if (m[k] !== want[k]) throw new Reject("ATTRIBUTION_MISMATCH", k);
  }
  if (m.patchDigest !== want.patchDigest) throw new Reject("PATCH_MISMATCH");
  if (m.oracleDigest !== want.oracleDigest) throw new Reject("ORACLE_MISMATCH");
}
