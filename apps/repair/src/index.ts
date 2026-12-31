import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  IDENTIFIER,
  isPatchPath,
  REVISION,
  type ReviewPacket,
  type Verdict,
} from "../../review/src/index.ts";

const DIGEST = /^sha256:[0-9a-f]{64}$/;
export interface RepairAttempt {
  head: string;
  check: string;
  outcome: Verdict;
  evidence: string | null;
  oracle: string;
  environment: string;
  dependencyLock: string;
  /** Already mapped by a trusted source index. Raw logs are deliberately not accepted. */
  frames: readonly { path: string; line: number }[];
  rollbackVerified: boolean;
}
interface RepairOptions {
  base: string;
  head: string;
  dependencyLock: string;
  attempts: readonly RepairAttempt[];
  review: ReviewPacket | null;
  /** Set by the trusted workflow after retrieving the exact-head review. */
  currentReview: boolean;
}

/** Produces dry-run release evidence. No retry overwrites an earlier observation. */
export function repairPacket(options: RepairOptions) {
  const { base, head, dependencyLock, attempts, review, currentReview } = options;
  if (
    !REVISION.test(base) ||
    !REVISION.test(head) ||
    head === base ||
    !DIGEST.test(dependencyLock) ||
    attempts.length < 2 ||
    attempts.length > 8
  )
    return { status: "no-go", reason: "attempt-bound" } as const;
  const history: RepairAttempt[] = [];
  for (const item of attempts) {
    if (
      !REVISION.test(item.head) ||
      !IDENTIFIER.test(item.check) ||
      !DIGEST.test(item.oracle) ||
      !DIGEST.test(item.environment) ||
      !DIGEST.test(item.dependencyLock) ||
      !["pass", "fail", "timeout", "blocked", "skipped"].includes(item.outcome) ||
      item.frames.length > 16
    )
      return { status: "no-go", reason: "malformed-attempt" } as const;
    history.push({
      head: item.head,
      check: item.check,
      outcome: item.outcome,
      evidence: item.evidence !== null && DIGEST.test(item.evidence) ? item.evidence : null,
      oracle: item.oracle,
      environment: item.environment,
      dependencyLock: item.dependencyLock,
      frames: item.frames
        .filter(({ path, line }) => isPatchPath(path) && Number.isSafeInteger(line) && line > 0)
        .map(({ path, line }) => ({ path, line })),
      rollbackVerified: item.rollbackVerified,
    });
  }
  const first = history[0];
  const last = history.at(-1);
  const receipts = new Map<string, Set<Verdict>>();
  for (const item of history) {
    const key =
      item.head +
      "/" +
      item.check +
      "/" +
      item.oracle +
      "/" +
      item.environment +
      "/" +
      item.dependencyLock;
    const results = receipts.get(key) ?? new Set<Verdict>();
    results.add(item.outcome);
    receipts.set(key, results);
  }
  const flaky = [...receipts.values()].some(
    (outcomes) => outcomes.has("pass") && outcomes.has("fail"),
  );
  let reason: string | null = null;
  if (history.some(({ evidence }) => evidence === null)) reason = "missing-evidence";
  else if (
    history.some(
      ({ outcome }) => outcome === "skipped" || outcome === "timeout" || outcome === "blocked",
    )
  )
    reason = "incomplete-run";
  else if (flaky) reason = "inconsistent-retry";
  else if (
    !first ||
    !last ||
    first.head !== base ||
    last.head !== head ||
    first.outcome !== "fail" ||
    last.outcome !== "pass" ||
    first.check !== last.check ||
    first.oracle !== last.oracle ||
    first.environment !== last.environment ||
    first.dependencyLock !== dependencyLock ||
    last.dependencyLock !== dependencyLock
  )
    reason = "unreproduced-repair";
  else if (!last.rollbackVerified) reason = "rollback-unverified";
  else if (
    !review ||
    review.state !== "ready" ||
    review.subject.base !== base ||
    review.subject.head !== head ||
    review.subject.oracle !== last.oracle ||
    review.subject.environment !== last.environment ||
    review.regression !== last.check ||
    review.runs.base.checks.find(({ id }) => id === first.check)?.artifact !== first.evidence ||
    review.runs.candidate.checks.find(({ id }) => id === last.check)?.artifact !== last.evidence ||
    !currentReview ||
    review.evidenceClass !== "observed"
  )
    reason = "independent-review-required";
  const evidence = {
    schema: "generatedart.repair-packet/v1",
    base,
    head,
    dependencyLock,
    history,
    flaky,
    reason,
    review: review?.digest ?? null,
    evidenceClass: review?.evidenceClass ?? "synthetic",
  } as const;
  return {
    status: reason === null ? "reviewable" : "no-go",
    ...evidence,
    digest: structuredDigest("repair-packet/v1", evidence),
  } as const;
}
