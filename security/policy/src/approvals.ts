import { verify, type KeyObject } from "node:crypto";
import { canonicalize } from "./digest.ts";
import { closed, int, oneOf, SHA256, str } from "./shape.ts";

/**
 * Human approval. The system only ever holds PUBLIC keys. Signing happens on a
 * device the agents cannot reach, so no code path here can mint an approval.
 */
export interface Approval {
  schema: "generatedart.approval/v1";
  approvalId: string;
  project: string;
  tool: string;
  subjectDigest: string;
  policyDigest: string;
  author: string;
  approver: string;
  notBefore: number;
  expiresAt: number;
  nonce: string;
}
export interface SignedApproval {
  approval: Approval;
  signature: string;
}

export interface ApprovalKey {
  approver: string;
  publicKey: KeyObject;
}

export interface NonceStore {
  /** Atomically records the nonce. Returns false when it was already used. */
  consume(nonce: string): boolean;
}

export class MemoryNonceStore implements NonceStore {
  #used = new Set<string>();
  consume(nonce: string): boolean {
    if (this.#used.has(nonce)) return false;
    this.#used.add(nonce);
    return true;
  }
}

/** The exact bytes a human key signs. The prefix keeps them distinct from any other record. */
export function approvalBytes(approval: Approval): Buffer {
  return Buffer.from(`generatedart:approval/v1\n${canonicalize(approval)}`);
}

/** One spelling per principal, so that two spellings cannot pass as two people. */
export const PRINCIPAL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A regular expression alone would also accept a list with one name in it. */
export const isPrincipal = (id: unknown): id is string =>
  typeof id === "string" && PRINCIPAL_ID.test(id);
const shape = closed({
  approval: closed({
    schema: oneOf("generatedart.approval/v1"),
    approvalId: str(PRINCIPAL_ID),
    project: str(PRINCIPAL_ID),
    tool: str(/^[a-z.-]{1,64}$/),
    subjectDigest: str(SHA256),
    policyDigest: str(SHA256),
    author: str(PRINCIPAL_ID),
    approver: str(PRINCIPAL_ID),
    notBefore: int(),
    expiresAt: int(),
    nonce: str(/^[0-9a-f]{32}$/),
  }),
  signature: str(/^[A-Za-z0-9+/]{86}==$/),
});

export const MAX_APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ApprovalFailure =
  | "APPROVAL_MISSING"
  | "APPROVAL_MALFORMED"
  | "APPROVAL_UNKNOWN_KEY"
  | "APPROVAL_FORGED"
  | "APPROVAL_SELF"
  | "APPROVAL_WRONG_SUBJECT"
  | "APPROVAL_STALE"
  | "APPROVAL_REVOKED"
  | "APPROVAL_REPLAYED";

export function checkApproval(
  signed: unknown,
  expected: {
    project: string;
    tool: string;
    subjectDigest: string;
    policyDigest: string;
    author: string;
    reviewer: string | undefined;
    now: number;
  },
  keys: readonly ApprovalKey[],
  revoked: ReadonlySet<string>,
  nonces: NonceStore,
): ApprovalFailure | null {
  if (signed === undefined || signed === null) return "APPROVAL_MISSING";
  if (shape(signed, "approval")) return "APPROVAL_MALFORMED";
  const { approval, signature } = signed as SignedApproval;
  const key = keys.find((k) => k.approver === approval.approver);
  if (!key || key.publicKey.asymmetricKeyType !== "ed25519") return "APPROVAL_UNKNOWN_KEY";
  if (!verify(null, approvalBytes(approval), key.publicKey, Buffer.from(signature, "base64"))) {
    return "APPROVAL_FORGED";
  }
  // The author is taken from host records, not from the approval alone.
  if ([expected.author, approval.author, expected.reviewer].includes(approval.approver))
    return "APPROVAL_SELF";
  if (
    approval.author !== expected.author ||
    approval.project !== expected.project ||
    approval.tool !== expected.tool ||
    approval.subjectDigest !== expected.subjectDigest ||
    approval.policyDigest !== expected.policyDigest
  )
    return "APPROVAL_WRONG_SUBJECT";
  if (
    // Written as "not inside the window" so a missing clock cannot pass.
    !(expected.now >= approval.notBefore && expected.now < approval.expiresAt) ||
    approval.expiresAt - approval.notBefore > MAX_APPROVAL_WINDOW_MS
  )
    return "APPROVAL_STALE";
  if (revoked.has(approval.approvalId)) return "APPROVAL_REVOKED";
  // Consumed last, so a rejected request never burns a valid approval.
  // An asynchronous store would return a promise, which is not a yes.
  const fresh: unknown = nonces.consume(approval.nonce);
  if (fresh !== true) return "APPROVAL_REPLAYED";
  return null;
}
