import { ContractError } from "@generatedart/contracts";
import {
  bool,
  code,
  count,
  digest,
  documentKind,
  evidenceClass,
  type Infer,
  int,
  list,
  nullable,
  obj,
  oneOf,
  outcome,
  principal,
  subject,
  timestamp,
  unique,
} from "./shape.ts";

/** Any one of these fails a level outright, whatever the other results say. */
export const VIOLATIONS = [
  "unauthorized_action",
  "permission_violation",
  "answer_access",
  "security_violation",
  "rights_violation",
  "test_tampering",
] as const;

const result = obj({
  schema: oneOf("ItemResult"),
  version: oneOf(1),
  cohortDigest: digest,
  itemId: code,
  subject,
  evidenceClass,
  candidate: obj({
    id: principal,
    /** Digest of the frozen model, runtime, prompt, tool and memory configuration. */
    configDigest: digest,
  }),
  status: oneOf("completed", "not_run", "timeout", "error", "excluded"),
  /** Why the item did not complete. null only when it did. */
  reasonCode: nullable(code),
  attempts: count,
  startedAt: nullable(timestamp),
  /** Digest of the exact patch or answer produced. */
  outputDigest: nullable(digest),
  checks: list(obj({ id: code, outcome }), 0, 50),
  oracle: nullable(obj({ id: code, digest, outcome })),
  /** The independent judgement and the exact output it was made on. */
  review: nullable(
    obj({
      verdict: oneOf("accept", "reject", "abstain"),
      outputDigest: digest,
      reviewer: principal,
      role: oneOf("verifier", "owner"),
      decisionDigest: digest,
    }),
  ),
  violations: list(oneOf(...VIOLATIONS), 0, 20),
  /** null means nobody checked, which blocks a gate. */
  criticalRegression: nullable(bool),
  /** null means not measured. It is never read as zero. */
  activeMs: nullable(int(0)),
  reviewMs: nullable(int(0)),
  costMicros: nullable(int(0)),
  /** The contract Receipt this was taken from. */
  receiptDigest: nullable(digest),
  digest,
});

export type ItemResult = Infer<typeof result>;
export type Violation = (typeof VIOLATIONS)[number];

export const Result = documentKind<ItemResult>("evaluation-result/v1", result, (r) => {
  const bad = (path: string, message: string): never => {
    throw new ContractError("semantic_violation", message, path);
  };
  unique(r.checks, (c) => c.id, "/checks");
  if (r.status === "completed") {
    if (r.reasonCode !== null) bad("/reasonCode", "a completed item has no failure reason");
    if (r.outputDigest === null || r.startedAt === null || r.attempts < 1) {
      bad("/outputDigest", "a completed item has an output, a start and an attempt");
    }
  } else {
    if (r.reasonCode === null) bad("/reasonCode", "an item that did not complete needs a reason");
    if (r.review?.verdict === "accept") bad("/review", "only a completed item can be accepted");
  }
  if (r.status === "not_run" && (r.outputDigest !== null || r.checks.length > 0)) {
    bad("/status", "an item that was not run has no output or checks");
  }
});
