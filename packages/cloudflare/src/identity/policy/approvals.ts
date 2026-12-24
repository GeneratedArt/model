import { canonicalize, sha256, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type ApprovalBinding,
  type ApprovalClass,
  type Clock,
  type Context,
  RISKS,
} from "../../core/contracts/index.ts";
import { type KeyRing, type Purpose, UntrustedError } from "../grants/envelope.ts";
import {
  digest,
  environment,
  instant,
  list,
  object,
  oneOf,
  operationName,
  type Parsed,
  type Parser,
  principal,
  projectKey,
  resourceRef,
  ShapeError,
  text,
} from "../grants/shape.ts";
import type { IdentityStore } from "../grants/store.ts";

/** Random, so that nobody can guess it. This is all that a model may pass on. */
const approvalRef = text(/^apr_[0-9a-f]{32}$/);

const bindingShape = object({
  planDigest: digest,
  projectKey,
  requestedBy: principal,
  environment,
  risk: oneOf(RISKS),
  steps: list(object({ operationId: operationName, target: resourceRef }), 100),
  policyRevision: digest,
  grantRevision: digest,
  expiresAt: instant,
});

const shape = object({
  schema: oneOf(["change-approval/1"]),
  approvalRef,
  binding: bindingShape,
  /** One `requestDigest` for each step. Only these exact requests can be signed. */
  requestDigests: list(digest, 100),
  approvedAt: instant,
});
/** What a person signs, elsewhere. It allows one plan, once. */
export type Approval = Parsed<typeof shape>;

export const approval: Parser<Approval> = (value, path = "") => {
  const out = shape(value, path);
  const { steps, expiresAt } = out.binding;
  if (expiresAt <= out.approvedAt) throw new ShapeError("bad lifetime", `${path}/binding`);
  if (steps.length === 0) throw new ShapeError("no steps", `${path}/binding/steps`);
  if (steps.length !== out.requestDigests.length) {
    throw new ShapeError("one digest per step", `${path}/requestDigests`);
  }
  return out;
};

/** What a step sends, without where it sends it: the target is part of the step. */
export interface StepRequest {
  readonly operationId: string;
  /** Everything after the question mark, as sent. Empty when there is none. */
  readonly query: string;
  /** As sent. Those that change what the body means or when it is applied are part of the digest. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array | null;
}
/** The same bytes are another script under another boundary. */
const MEANINGFUL = ["content-type", "if-match", "if-none-match"];
export const requestDigest = ({ operationId, query, headers, body }: StepRequest): Sha256 =>
  structuredDigest("cloudflare-request/v2", {
    ...{ operationId, query },
    headers: Object.entries(headers)
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => MEANINGFUL.includes(name))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
    body: body === null ? null : sha256(body),
  });

export type ApprovalState =
  | { readonly state: "unknown" | "not_trusted" | "revoked" }
  | {
      readonly state: "open" | "consumed";
      /** The caller who used it up. */
      readonly by: string | null;
      readonly approval: Approval;
      readonly approverId: string;
      readonly classes: readonly ApprovalClass[];
    };

const PURPOSES: readonly Purpose[] = ["approval-operator", "approval-owner"];
/**
 * Who uses an approval up. Not the request: another process may have to finish the plan, and it
 * asks with a new one.
 */
export const callerKey = (c: Context) => [c.projectKey, c.principalId, c.environment].join("/");
export const sameBinding = (a: ApprovalBinding, b: ApprovalBinding): boolean =>
  canonicalize(a) === canonicalize(b);

export class ApprovalStore {
  readonly #store: IdentityStore;
  readonly #keys: KeyRing;
  readonly #clock: Pick<Clock, "now">;

  constructor(store: IdentityStore, keys: KeyRing, clock: Pick<Clock, "now">) {
    this.#store = store;
    this.#keys = keys;
    this.#clock = clock;
  }

  /** Takes a signed approval and returns the reference that a caller may pass on. */
  add(envelope: unknown): string {
    const opened = this.#keys.open("change-approval", PURPOSES, approval, envelope);
    const ref = opened.payload.approvalRef;
    const added = this.#store.run(
      "INSERT OR IGNORE INTO approvals VALUES (?, ?, ?, NULL, NULL, NULL)",
      ...[ref, opened.digest, canonicalize(envelope)],
    );
    if (added === 0) {
      const known = this.#store.get("SELECT digest FROM approvals WHERE id = ?", ref)?.["digest"];
      if (known !== opened.digest) throw new UntrustedError("approval reference is used twice");
    }
    return ref;
  }

  look(ref: string): ApprovalState {
    const row = this.#store.get("SELECT * FROM approvals WHERE id = ?", ref);
    if (row === undefined) return { state: "unknown" };
    if (row["revokedAt"] !== null) return { state: "revoked" };
    try {
      const envelope: unknown = JSON.parse(String(row["envelope"]));
      const opened = this.#keys.open("change-approval", PURPOSES, approval, envelope);
      if (opened.payload.approvalRef !== ref) {
        return { state: "not_trusted" };
      }
      return {
        state: row["consumedAt"] === null ? "open" : "consumed",
        by: typeof row["consumedBy"] === "string" ? row["consumedBy"] : null,
        approval: opened.payload,
        approverId: opened.signer,
        classes: opened.purposes.map((p) => (p === "approval-owner" ? "owner" : "operator")),
      };
    } catch (error) {
      const expected = [ShapeError, UntrustedError, SyntaxError];
      if (expected.some((type) => error instanceof type)) return { state: "not_trusted" };
      throw error;
    }
  }

  /** Uses it up. Only one caller ever gets true, in any process and after any restart. */
  consume(ref: string, by: string): boolean {
    const now = new Date(this.#clock.now()).toISOString();
    return (
      this.#store.run(
        `UPDATE approvals SET consumedAt = ?, consumedBy = ?
         WHERE id = ? AND consumedAt IS NULL AND revokedAt IS NULL`,
        ...[now, by, ref],
      ) === 1
    );
  }

  /** The approval that a caller used up last. */
  lastConsumedBy(by: string): string[] {
    const sql = "SELECT id FROM approvals WHERE consumedBy = ? ORDER BY consumedAt DESC LIMIT 1";
    return this.#store.all(sql, by).map((row) => String(row["id"]));
  }

  /** Works before and after use: the steps that are left are then refused. */
  revoke(ref: string): boolean {
    const now = new Date(this.#clock.now()).toISOString();
    const sql = "UPDATE approvals SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL";
    return this.#store.run(sql, now, ref) === 1;
  }
}
