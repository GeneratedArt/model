import { structuredDigest } from "@generatedart/contracts";

export const REVISION = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
export const IDENTIFIER = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export const isPatchPath = (path: string) =>
  path.length <= 240 && path.split("/").every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part));

export interface PatchSubject {
  repository: string;
  base: string;
  head: string;
  baseTree: string;
  headTree: string;
  patch: string;
  oracle: string;
  environment: string;
  policy: string;
  author: string;
  paths: readonly string[];
}
export type Verdict = "pass" | "fail" | "blocked" | "skipped" | "timeout";
export interface Check {
  id: string;
  verdict: Verdict;
  artifact: string;
}
export interface Observation {
  tree: string;
  oracle: string;
  environment: string;
  checks: readonly Check[];
}

export type ReviewState = "ready" | "blocked";
export interface ReviewPacket {
  schema: "generatedart.patch-review/v1";
  evidenceClass: "synthetic" | "observed";
  subject: PatchSubject;
  requirements: readonly string[];
  regression: string;
  state: ReviewState;
  reason: string | null;
  runs: { base: Observation; candidate: Observation; rollback: Observation };
  digest: string;
}

export interface ReviewInputs {
  subject: PatchSubject;
  /** Resolved by the host from current checkout and reviewer-owned inputs. */
  current: { base: string; head: string; oracle: string; environment: string; policy: string };
  /** Resolved independently from Git or the accepted scoped draft. */
  checkout?: Pick<PatchSubject, "baseTree" | "headTree" | "patch">;
  /** Scope and checks come from the reviewed task and evaluator, respectively. */
  scope: readonly string[];
  requirements: readonly string[];
  regression: string;
  evidenceClass: ReviewPacket["evidenceClass"];
  /** Host observations from a trusted external oracle. Never candidate-supplied output. */
  runs: ReviewPacket["runs"];
}

function validateSubject(subject: PatchSubject) {
  return (
    subject.repository === "GeneratedArt/model" &&
    REVISION.test(subject.base) &&
    REVISION.test(subject.head) &&
    subject.base !== subject.head &&
    IDENTIFIER.test(subject.author) &&
    [
      subject.baseTree,
      subject.headTree,
      subject.patch,
      subject.oracle,
      subject.environment,
      subject.policy,
    ].every((digest) => DIGEST.test(digest)) &&
    subject.baseTree !== subject.headTree &&
    subject.paths.length > 0 &&
    subject.paths.length <= 24 &&
    new Set(subject.paths.map((path) => path.toLowerCase())).size === subject.paths.length &&
    subject.paths.every(isPatchPath)
  );
}

function judge({
  subject,
  current,
  checkout,
  scope,
  requirements,
  regression,
  runs,
}: ReviewInputs) {
  if (!validateSubject(subject)) return "invalid-subject";
  if (
    subject.base !== current.base ||
    subject.head !== current.head ||
    subject.oracle !== current.oracle ||
    subject.environment !== current.environment ||
    subject.policy !== current.policy
  )
    return "stale-subject";
  if (
    checkout &&
    (checkout.baseTree !== subject.baseTree ||
      checkout.headTree !== subject.headTree ||
      checkout.patch !== subject.patch)
  )
    return "stale-subject";
  if (subject.paths.some((path) => !scope.includes(path))) return "outside-scope";
  if (
    requirements.length === 0 ||
    requirements.length > 50 ||
    new Set(requirements).size !== requirements.length ||
    !requirements.every((id) => IDENTIFIER.test(id)) ||
    !requirements.includes(regression)
  )
    return "invalid-check-set";

  for (const [phase, tree] of [
    ["base", subject.baseTree],
    ["candidate", subject.headTree],
    ["rollback", subject.baseTree],
  ] as const) {
    const run = runs[phase];
    if (
      run.tree !== tree ||
      run.oracle !== subject.oracle ||
      run.environment !== subject.environment
    )
      return "observation-mismatch";
    if (
      run.checks.length !== requirements.length ||
      new Set(run.checks.map(({ id }) => id)).size !== requirements.length
    )
      return "missing-or-duplicate-check";
    for (const id of requirements) {
      const check = run.checks.find((entry) => entry.id === id);
      if (!check || !DIGEST.test(check.artifact)) return "missing-check-artifact";
      const expected = phase !== "candidate" && id === regression ? "fail" : "pass";
      if (check.verdict !== expected) return "unexpected-check-outcome";
    }
  }
  return null;
}

/**
 * Builds a draft packet from host observations. A ready packet has a verified red/green/red
 * sequence and unchanged controls. Its digest provides identity, never proof of origin.
 */
export function createReviewPacket(inputs: ReviewInputs): ReviewPacket {
  const reason = judge(inputs);
  const subject = inputs.subject;
  const summarize = (run: Observation): Observation => ({
    tree: run.tree,
    oracle: run.oracle,
    environment: run.environment,
    checks: run.checks.map(({ id, verdict, artifact }) => ({ id, verdict, artifact })),
  });
  const packet = {
    schema: "generatedart.patch-review/v1",
    evidenceClass: inputs.evidenceClass,
    state: reason === null ? "ready" : "blocked",
    reason,
    subject: {
      repository: subject.repository,
      base: subject.base,
      head: subject.head,
      baseTree: subject.baseTree,
      headTree: subject.headTree,
      patch: subject.patch,
      oracle: subject.oracle,
      environment: subject.environment,
      policy: subject.policy,
      author: subject.author,
      paths: [...subject.paths].sort(),
    },
    requirements: [...inputs.requirements].sort(),
    regression: inputs.regression,
    runs: {
      base: summarize(inputs.runs.base),
      candidate: summarize(inputs.runs.candidate),
      rollback: summarize(inputs.runs.rollback),
    },
  } as const;
  return { ...packet, digest: structuredDigest("patch-review/v1", packet) };
}

export interface HumanReview {
  packetDigest: string;
  reviewer: string;
  verdict: "approve" | "reject";
  expiresAt: number;
}

/**
 * The owner supplies a packet and decision from separate trusted stores. No identity,
 * decision, or check report embedded in writer output may be forwarded to this function.
 */
export function reviewIsCurrent(
  recorded: ReviewPacket,
  decision: HumanReview,
  currentDigest: string,
  at: number,
): boolean {
  const { digest, ...body } = recorded;
  return (
    recorded.state === "ready" &&
    recorded.evidenceClass === "observed" &&
    decision.verdict === "approve" &&
    IDENTIFIER.test(decision.reviewer) &&
    decision.reviewer !== recorded.subject.author &&
    Number.isSafeInteger(at) &&
    Number.isSafeInteger(decision.expiresAt) &&
    at < decision.expiresAt &&
    decision.packetDigest === digest &&
    digest === currentDigest &&
    digest === structuredDigest("patch-review/v1", body)
  );
}
