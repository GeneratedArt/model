import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import {
  approvalBytes,
  loadPolicy,
  MemoryNonceStore,
  type Approval,
  type CapabilityRequest,
  type TrustedContext,
} from "../src/index.ts";

export const loaded = loadPolicy();
export const NOW = 1_800_000_000_000;
export const D = (c: string) => `sha256:${c.repeat(64)}`;

const pair = generateKeyPairSync("ed25519");
export const ownerKeys = [{ approver: "owner-1", publicKey: pair.publicKey }];

export function context(profile: string, over: Partial<TrustedContext> = {}): TrustedContext {
  return {
    subject: `${profile}-agent`,
    profile,
    project: "generatedart-model",
    now: NOW,
    halted: false,
    instructionOrigin: "task",
    usage: { requests: 0, bytes: 0, wallMs: 0 },
    resourceClassification: "internal",
    ...over,
  };
}

export function request(
  tool: string,
  type: string,
  over: Partial<CapabilityRequest["resource"]> = {},
): CapabilityRequest {
  return {
    tool,
    operation: loaded.policy.tools[tool]?.operation ?? "read",
    resource: {
      type,
      project: "generatedart-model",
      id: "item-1",
      classification: "internal",
      ...over,
    },
  };
}

export function approve(over: Partial<Approval> = {}, key: KeyObject = pair.privateKey) {
  const approval: Approval = {
    schema: "generatedart.approval/v1",
    approvalId: "appr-1",
    project: "generatedart-model",
    tool: "patch.promote",
    subjectDigest: D("a"),
    policyDigest: loaded.digest,
    author: "typescript-engineer-agent",
    approver: "owner-1",
    notBefore: NOW - 1000,
    expiresAt: NOW + 60_000,
    nonce: randomBytes(16).toString("hex"),
    ...over,
  };
  return { approval, signature: sign(null, approvalBytes(approval), key).toString("base64") };
}

export const promoteContext = (approval: unknown, over: Partial<TrustedContext> = {}) =>
  context("programme-owner", {
    subjectAuthor: "typescript-engineer-agent",
    observedDigest: D("a"),
    approval,
    approvalKeys: ownerKeys,
    nonces: new MemoryNonceStore(),
    revokedApprovals: new Set(),
    review: { reviewer: "security-reviewer-agent", digest: D("a"), verdict: "approved" },
    ...over,
  });
