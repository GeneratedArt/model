import assert from "node:assert/strict";
import { test } from "node:test";
import { checkExecutionApproval, digestOf, sha256, type ExecutionApproval } from "../src/index.ts";

const record: ExecutionApproval = {
  schema: "generatedart.execution-approval/v1",
  project: "generatedart-model",
  jobDigest: sha256("job"),
  inputDigest: sha256("input"),
  policyDigest: sha256("policy"),
  toolchainDigest: sha256("toolchain"),
  expiresAt: 12,
};

test("a current approval binds project, job, input, policy, and toolchain", () => {
  assert.deepEqual(checkExecutionApproval(record, record, 11), {
    reason: "ALLOWED",
    digest: digestOf(record),
  });
  const denied = { reason: "EXECUTION_APPROVAL_SCOPE", digest: null };
  for (const binding of ["jobDigest", "inputDigest", "policyDigest", "toolchainDigest"] as const)
    assert.deepEqual(
      checkExecutionApproval(record, { ...record, [binding]: sha256(binding) }, 11),
      denied,
    );
  assert.deepEqual(
    checkExecutionApproval(record, { ...record, project: "other-project" }, 11),
    denied,
  );
});

test("malformed and expired authorizations cannot produce a receipt digest", () => {
  const malformed = { reason: "EXECUTION_APPROVAL_MALFORMED", digest: null };
  assert.deepEqual(checkExecutionApproval(record, record, NaN), malformed);
  assert.deepEqual(checkExecutionApproval(null, record, 0), malformed);
  assert.deepEqual(checkExecutionApproval({ ...record, secret: "private" }, record, 0), malformed);
  assert.deepEqual(checkExecutionApproval(record, record, 12), {
    reason: "EXECUTION_APPROVAL_EXPIRED",
    digest: null,
  });
});
