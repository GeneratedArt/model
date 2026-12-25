import { createHmac, randomBytes } from "node:crypto";
import { digestOf } from "./digest.ts";
import type { CapabilityRequest, Decision, TrustedContext } from "./engine.ts";
import type { LoadedPolicy } from "./policy.ts";

/**
 * Every field is a number, a digest or a member of a closed list. Attacker
 * controlled strings (tool names, ids, paths) can never be copied in.
 */
export interface DecisionReceipt {
  schema: "generatedart.decision-receipt/v1";
  seq: number;
  /** Null when the host had no usable clock. */
  at: number | null;
  effect: "allow" | "deny";
  reason: string;
  profile: string;
  principal: string;
  tool: string;
  operation: string;
  resourceType: string;
  project: string;
  classification: string;
  /** Keyed with a per-log secret so a low-entropy id cannot be guessed back. */
  resourceTag: string;
  policyDigest: string;
  previous: string;
  digest: string;
}

const GENESIS = `sha256:${"0".repeat(64)}`;
const UNKNOWN = "UNRECOGNISED";

export class ReceiptLog {
  #key: Buffer;
  #receipts: DecisionReceipt[] = [];
  readonly #loaded: LoadedPolicy;

  constructor(loaded: LoadedPolicy, key: Buffer = randomBytes(32)) {
    this.#loaded = loaded;
    this.#key = key;
  }

  append(request: unknown, ctx: TrustedContext, decision: Decision): DecisionReceipt {
    const { policy } = this.#loaded;
    const object = (value: unknown): object =>
      typeof value === "object" && value !== null ? value : {};
    const r: Partial<CapabilityRequest> = object(request);
    const res: Partial<CapabilityRequest["resource"]> = object(r.resource);
    const known = (value: unknown, allowed: readonly string[]) =>
      typeof value === "string" && allowed.includes(value) ? value : UNKNOWN;
    // String() would run code or throw on some request values, and lose the receipt.
    const text = (value: unknown) => (typeof value === "string" ? value : null);
    const profile = known(ctx.profile, Object.keys(policy.profiles));
    const body = {
      schema: "generatedart.decision-receipt/v1" as const,
      seq: this.#receipts.length,
      at: Number.isSafeInteger(ctx.now) ? ctx.now : null,
      effect: decision.effect,
      reason: decision.reason,
      profile,
      principal: profile === UNKNOWN ? UNKNOWN : (policy.profiles[profile] ?? UNKNOWN),
      tool: known(r.tool, Object.keys(policy.tools)),
      operation: known(r.operation, [...policy.operations, ...policy.neverGranted]),
      resourceType: known(res.type, [...policy.resourceTypes, ...policy.neverReachable]),
      project: known(res.project, policy.projects),
      classification: known(ctx.resourceClassification, policy.classifications),
      resourceTag: createHmac("sha256", this.#key)
        .update(JSON.stringify([res.type, res.id, res.path].map(text)))
        .digest("hex"),
      policyDigest: decision.policyDigest,
      previous: this.head,
    };
    const receipt: DecisionReceipt = { ...body, digest: digestOf(body) };
    this.#receipts.push(Object.freeze(receipt));
    return receipt;
  }

  get head(): string {
    return this.#receipts.at(-1)?.digest ?? GENESIS;
  }
  get receipts(): readonly DecisionReceipt[] {
    return [...this.#receipts];
  }
}

/**
 * Detects edits, reordering and gaps. Truncation of the tail is only visible
 * against `anchor`, a head digest and count kept somewhere the log writer
 * cannot modify, so callers must supply it.
 */
export function verifyChain(
  receipts: readonly DecisionReceipt[],
  anchor: { head: string; count: number },
): { ok: boolean; problem: string | null } {
  let previous = GENESIS;
  for (const [i, receipt] of receipts.entries()) {
    const { digest, ...body } = receipt;
    if (body.seq !== i) return { ok: false, problem: `sequence break at ${i}` };
    if (body.previous !== previous) return { ok: false, problem: `link break at ${i}` };
    if (digestOf(body) !== digest) return { ok: false, problem: `content changed at ${i}` };
    previous = digest;
  }
  if (receipts.length !== anchor.count || previous !== anchor.head) {
    return { ok: false, problem: "head does not match the external anchor" };
  }
  return { ok: true, problem: null };
}
