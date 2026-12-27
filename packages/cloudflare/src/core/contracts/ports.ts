import type { Sha256 } from "@generatedart/contracts";
import type { Context } from "./context.ts";
import type { OperationDescriptor, Risk } from "./descriptor.ts";
import type { ErrorCode, OutcomeStatus } from "./errors.ts";
import type { Outcome } from "./outcome.ts";
import type { ProposedCall } from "./proposal.ts";
import type { ResourceKind, ResourceRef } from "./resource.ts";

// Every part of the connector that touches something outside it. The host injects them, and
// tests inject fixtures. None has a default that reaches a network.

/** Wall-clock time in milliseconds since 1970, plus timers. */
export interface Clock {
  now(): number;
  /** Runs `run` after `ms`. Returns a function that cancels it. */
  after(ms: number, run: () => void): () => void;
}

// Provider requests (#76 sends, #71 provides the fixture)

export interface HttpRequest {
  readonly method: NonNullable<OperationDescriptor["method"]>;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array | null;
}

export interface HttpResponse {
  readonly status: number;
  /** Names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
}

/** Sends one request, follows no redirect and retries nothing. Throws only `HttpFailure`. */
export interface HttpPort {
  /** Whether answers are scripted. Decides the evidence class of every result. */
  readonly synthetic: boolean;
  send(request: HttpRequest, signal: AbortSignal): Promise<HttpResponse>;
}

/** No complete response. `sent` is false only if the provider certainly saw nothing. */
export class HttpFailure extends Error {
  override readonly name = "HttpFailure";
  readonly sent: boolean;
  constructor(sent: boolean) {
    super(sent ? "the request may have arrived" : "the request was not sent");
    this.sent = sent;
  }
}

// Identity (#67 grants and aliases, #72 credentials, #74 policy)

/** Provider IDs of one target. They stay inside the transport and trusted adapters. */
export interface ResolvedTarget {
  /** Values for the placeholders of an operation's path, such as `account_id`. */
  readonly pathIds: Readonly<Record<string, string>>;
  readonly grantRevision: string;
}

/** Knows only what the caller's grant lists. Null means unknown or not granted, never which. */
export interface AliasDirectory {
  resolve(context: Context, ref: ResourceRef): ResolvedTarget | null;
  /** The reference for a provider ID, so that adapters can leave out everything else. */
  aliasOf(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    providerId: string,
  ): ResourceRef | null;
}

/** What an inventory asks beyond single lookups. It too answers only from the caller's grant. */
export interface GrantDirectory extends AliasDirectory {
  /**
   * Every reference of a kind. A null scope means all of them. A zone is its own scope, but here
   * the alias of an account gives the zones in that account. An alias that an account and a zone
   * share gives both that zone and the zones in the account.
   */
  granted(context: Context, kind: ResourceKind, scopeAlias: string | null): readonly ResourceRef[];
  /**
   * For places where the provider or Wrangler gives a name and no ID, such as a queue. Scopes
   * are those of `granted`. Null means that nothing of this name is granted. Throws
   * `operation_disabled` if that cannot be told, because a name is missing or fits two things.
   */
  aliasOfName(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    name: string,
  ): ResourceRef | null;
}

export interface AuthorizationRequest {
  readonly context: Context;
  readonly descriptor: OperationDescriptor;
  /** Null only for a local operation about the whole project. */
  readonly target: ResourceRef | null;
  /** Needed exactly when the operation changes something. */
  readonly approval: ApprovalUse | null;
}

export interface AuthorizationDecision {
  /** Anything but `true` is a denial. */
  readonly allowed: boolean;
  /** A rule name, for receipts. */
  readonly reason: string;
  readonly policyRevision: string;
  readonly grantRevision: string;
}

/** Asked again before every request, retry and page. A throw is a denial. */
export interface Authorizer {
  authorize(request: AuthorizationRequest): Promise<AuthorizationDecision>;
}

/** What an approval is about. A change to any field needs a new approval. */
export interface ApprovalBinding {
  readonly planDigest: Sha256;
  readonly projectKey: string;
  /** The principal the plan was made for. The approver must be somebody else. */
  readonly requestedBy: string;
  readonly environment: Context["environment"];
  readonly risk: Risk;
  /** Every operation and target of the plan, in order. */
  readonly steps: readonly {
    readonly operationId: string;
    readonly target: ResourceRef;
    /** From `requestDigest`, over the call with its placeholders. */
    readonly requestDigest: Sha256;
  }[];
  readonly policyRevision: string;
  readonly grantRevision: string;
  readonly expiresAt: string;
}

export interface ApprovalUse {
  /** An opaque name. The approval itself is looked up on the server. */
  readonly approvalRef: string;
  readonly binding: ApprovalBinding;
}

export interface ApprovalGate {
  /** Uses the approval up for this plan. A second call is refused, also after a restart. */
  consume(context: Context, use: ApprovalUse): Promise<AuthorizationDecision>;
  /** Whether the approval this plan used up is still in force. Asked before every step. */
  confirm(context: Context, use: ApprovalUse): Promise<AuthorizationDecision>;
}

/** Permission to sign requests for a while. It has no property that holds the secret. */
export interface CredentialLease {
  /** Changes with every rotation. */
  readonly generation: string;
  /** Aborts when the credential is revoked or replaced. */
  readonly revoked: AbortSignal;
  /**
   * The headers that authenticate exactly this request. For a change it also gets the approved
   * call, and `requireSignable` of `core/transport` tells whether the two belong together. For a
   * read that is null.
   */
  sign(request: HttpRequest, call: MutationCall | null): Promise<Readonly<Record<string, string>>>;
}

export interface CredentialBroker {
  /** Throws `credential_unavailable` if there is no active credential for this use. */
  acquire(context: Context, descriptor: OperationDescriptor): Promise<CredentialLease>;
}

// Evidence (#75)

export interface ActivityEvent {
  /** `intent` is stored before a change is sent, and `reconciliation` after reading back. */
  readonly kind: "decision" | "intent" | "result" | "reconciliation";
  readonly projectKey: string;
  readonly principalId: string;
  readonly environment: Context["environment"];
  readonly requestId: string;
  readonly operationId: string;
  readonly operationVersion: number;
  /**
   * The manifest that the writer had, as in the provenance of an outcome. Null for an operation
   * that it does not have, such as a local one. The version is then 1 and says nothing about
   * an operation that has left the manifest; the intent of the change has the right one.
   * The receipt of a tool call names the registry of tools instead, also if it refuses a tool
   * that is not in it.
   */
  readonly manifestDigest: Sha256 | null;
  readonly target: ResourceRef | null;
  /** Of the arguments. The arguments themselves are never stored. */
  readonly argumentDigest: Sha256;
  readonly policyRevision: string | null;
  readonly grantRevision: string | null;
  readonly planDigest: Sha256 | null;
  readonly approvalRef: string | null;
  readonly attempt: number;
  readonly status: OutcomeStatus | "pending";
  readonly errorCode: ErrorCode | null;
  readonly providerRequestId: string | null;
  readonly beforeDigest: Sha256 | null;
  readonly afterDigest: Sha256 | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly evidenceClass: "synthetic" | "observed";
}

/** Resolves once the event is durable. If it throws, nothing may be changed. */
export interface AuditSink {
  append(event: ActivityEvent): Promise<{ readonly eventId: string; readonly digest: Sha256 }>;
  /**
   * For a change whose sender was interrupted. True only if the log proves that no request was
   * signed for it, and that none can be from now on: in one step it closes an intent that is
   * still open. Also true if the intent was closed like that before. If it never arrived, the log
   * must store a mark that refuses it later, or a sender with a slow clock could still use it.
   * False if one was signed. A log that cannot tell throws, or leaves this method out.
   */
  closeUnsent?(change: UnsentChange): Promise<boolean>;
}

/** One step of an approved plan, as its intent names it. */
export interface UnsentChange {
  readonly context: Context;
  readonly approvalRef: string;
  readonly planDigest: Sha256;
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly beforeDigest: Sha256 | null;
}

// Calling the provider (#76 implements, the other lanes use)

export interface OperationCall {
  readonly operationId: string;
  readonly target: ResourceRef;
  /** Query parameters or GraphQL variables that the operation's schema allows. */
  readonly params?: Readonly<Record<string, unknown>>;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface UploadFile {
  /** Module name, as the metadata refers to it. */
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

/** One step of an approved plan. */
export interface MutationCall {
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly files?: readonly UploadFile[];
  readonly approval: ApprovalUse;
  /** The same call as it was approved. Only its placeholders may differ. */
  readonly proposed: ProposedCall;
  /** Digest of the state that was read before the change. Null if nothing existed. */
  readonly beforeDigest: Sha256 | null;
}

/**
 * Sends one approved change, once. Only the plan executor (#83) uses it. An outcome of
 * `unknown` means that the change may have happened.
 */
export interface MutationClient {
  /** False while the provider is a fixture. Nothing in this phase accepts `true`. */
  readonly live: boolean;
  /**
   * `signal` stops a change that is not signed yet, and then nothing was sent. A signed one goes
   * on: to cut it off would only leave its outcome in doubt.
   */
  mutate(context: Context, call: MutationCall, signal?: AbortSignal): Promise<Outcome<unknown>>;
}

/**
 * The only way to read from the provider. It checks policy, resolves aliases, signs, sends
 * within the deadline and records. For a list the data is an array of at most `limit` items.
 * The data is the provider's own and may hold IDs, so an
 * adapter must reduce it to aliases before it returns anything.
 */
export interface OperationClient {
  read<T>(context: Context, call: OperationCall, signal?: AbortSignal): Promise<Outcome<T>>;
}
