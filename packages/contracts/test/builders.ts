import { type Draft, type RecordOf, sealRecord, sha256 } from "../src/index.ts";

export const SYNTHETIC_TEXT = "export const seed = 7;\nexport const size = 512;\n";
export const REVISION = "a".repeat(40);
export const subject = {
  repositoryId: 1,
  repository: "synthetic/example",
  revision: REVISION,
} as const;

const envelope = {
  schemaVersion: 1,
  project: "synthetic",
  classification: "public",
  policyVersion: "policy-0",
  createdAt: "2026-01-01T00:00:00.000Z",
  provenance: {
    producer: "fixture-author",
    method: "human",
    evidenceClass: "synthetic",
    derivedFrom: [],
  },
} as const;

type Overrides<N extends Parameters<typeof sealRecord>[0]["schema"]> = Partial<Draft<RecordOf<N>>>;

export function source(overrides: Overrides<"SourceRef"> = {}): RecordOf<"SourceRef"> {
  return sealRecord<"SourceRef">({
    ...structuredClone(envelope),
    schema: "SourceRef",
    id: "src_example-seed",
    origin: {
      kind: "git",
      subject,
      locator: { path: "src/art.ts", blobSha: "b".repeat(40), startLine: 1, endLine: 2 },
    },
    content: {
      digest: sha256(SYNTHETIC_TEXT),
      byteLength: Buffer.byteLength(SYNTHETIC_TEXT),
      mediaType: "text/typescript",
    },
    ...overrides,
  } as Draft<RecordOf<"SourceRef">>);
}

export function claim(overrides: Overrides<"Claim"> = {}): RecordOf<"Claim"> {
  return sealRecord<"Claim">({
    ...structuredClone(envelope),
    schema: "Claim",
    id: "clm_example-seed",
    subject,
    statement: "The synthetic artwork fixes its seed. Sentinel: Zażółć 生成 🎨.",
    kind: "fact",
    basis: "implemented",
    status: "received",
    confidence: "high",
    evidence: [{ sourceId: "src_example-seed", sourceDigest: source().digest }],
    supersedes: [],
    expiresAt: null,
    ...overrides,
  } as Draft<RecordOf<"Claim">>);
}

export function task(overrides: Overrides<"Task"> = {}): RecordOf<"Task"> {
  return sealRecord<"Task">({
    ...structuredClone(envelope),
    schema: "Task",
    id: "tsk_example-edit",
    subject,
    title: "Change the synthetic canvas size",
    profile: "creative-coder",
    role: "writer",
    purpose: "synthetic_fixture",
    dependsOn: [],
    gates: [],
    fileScopes: ["src/"],
    allowedTools: ["read_file", "write_file"],
    limits: { timeoutMs: 60000, maxAttempts: 2, maxTokens: 4096, maxCostMicros: 0 },
    requiresReview: true,
    ...overrides,
  } as Draft<RecordOf<"Task">>);
}

export function receipt(overrides: Overrides<"Receipt"> = {}): RecordOf<"Receipt"> {
  return sealRecord<"Receipt">({
    ...structuredClone(envelope),
    schema: "Receipt",
    id: "rcp_example-edit",
    subject,
    task: { id: task().id, digest: task().digest },
    actor: { id: "writer-1", role: "writer" },
    action: "propose_patch",
    outcome: "pass",
    reasonCode: null,
    attempt: 1,
    leaseEpoch: 1,
    startedAt: "2025-12-31T23:59:00.000Z",
    finishedAt: "2025-12-31T23:59:30.000Z",
    patchDigest: sha256("synthetic patch\n"),
    checks: [
      { id: "unit", required: true, outcome: "pass" },
      { id: "visual", required: false, outcome: "skip" },
    ],
    artifacts: [],
    ...overrides,
  } as Draft<RecordOf<"Receipt">>);
}

export function decision(overrides: Overrides<"Decision"> = {}): RecordOf<"Decision"> {
  return sealRecord<"Decision">({
    ...structuredClone(envelope),
    schema: "Decision",
    id: "dec_example-edit",
    subject,
    kind: "review",
    verdict: "approve",
    target: { digest: sha256("synthetic patch\n"), authoredBy: "writer-1" },
    decidedBy: { id: "verifier-1", role: "verifier" },
    reasons: ["checks_passed"],
    evidence: [{ id: receipt().id, digest: receipt().digest }],
    expiresAt: null,
    ...overrides,
  } as Draft<RecordOf<"Decision">>);
}

export const golden = () => [source(), claim(), task(), receipt(), decision()];
