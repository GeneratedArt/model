import { structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  effectiveRisk,
  refKey,
  requestDigest,
  requireContext,
  RESOURCE_REF_SCHEMA,
  type ActivityEvent,
  type ApprovalGate,
  type ApprovalUse,
  type AuditSink,
  type AuthorizationDecision,
  type Authorizer,
  type Clock,
  type Context,
  type ErrorCode,
  type OperationDescriptor,
  type ResourceRef,
  type Risk,
} from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import { closed, DEFAULT_PLAN_MS, PLAN_OPERATION } from "../planner/index.ts";
import {
  daysSince,
  EVIDENCE_REF,
  ineligible,
  INSTANT,
  isAbout,
  lookUp,
  ownCopy,
} from "./evidence.ts";

// Replacing a secret of a Worker. No type in this file has a place for the value: it goes from
// the vault to the provider inside the channel, which only the trusted broker implements.

/** A secret that may be rotated. The owner registers it. */
export interface RegisteredSecret {
  readonly worker: ResourceRef;
  readonly alias: string;
  /** The name of the binding at the provider. */
  readonly name: string;
}

/** What the vault says about one stored value. */
export interface VaultEntry {
  readonly resource: ResourceRef;
  readonly secretAlias: string;
  readonly isUsable: boolean;
  /**
   * Whether the vault last handed over this value for the secret. The provider never shows the
   * value it has, so this record is the only way to tell which one to go back to.
   */
  readonly isInUse: boolean;
  readonly keptUntil: string;
}

/** Metadata only. There is no method that returns a value. */
export interface VaultIndex {
  describe(vaultRef: string): Promise<VaultEntry | null>;
}

export interface SecretChannel {
  /** False while the provider is a fixture. Nothing in this phase accepts `true`. */
  readonly live: boolean;
  /** The names of the secrets a Worker has. */
  names(context: Context, worker: ResourceRef): Promise<readonly string[]>;
  /**
   * Hands the value over, once. Anything but the first two answers counts as unknown. Right
   * before the value leaves, the intent has to be marked as signed, as `policy.signing` of
   * `identity` does for every other request. If that is refused, nothing leaves and the answer is
   * `refused`. The activity log takes no `stored` for a change that was not signed.
   */
  put(
    context: Context,
    call: {
      readonly worker: ResourceRef;
      readonly name: string;
      readonly vaultRef: string;
      readonly approval: ApprovalUse;
    },
  ): Promise<"stored" | "refused" | "unknown">;
  /**
   * Which stored value the Worker was seen to use, as a reference. What the vault handed over
   * last does not show that. Null if nobody can tell.
   */
  inUse(
    context: Context,
    call: { readonly worker: ResourceRef; readonly name: string },
  ): Promise<string | null>;
}

export interface RotationRequest {
  readonly worker: ResourceRef;
  readonly secretAlias: string;
  readonly vaultRef: string;
  /** The value in use now, to go back to. Null only if the Worker has no such secret yet. */
  readonly previousRef: string | null;
}

export interface RotationPlan extends RotationRequest {
  readonly schema: "SecretRotationPlan";
  readonly version: 2;
  readonly operationId: string;
  /** The list of operations it was made with. With another one it cannot run, but what it began can be settled. */
  readonly manifestDigest: Sha256;
  readonly evidenceClass: "synthetic";
  readonly name: string;
  readonly projectKey: string;
  readonly requestedBy: string;
  readonly requestId: string;
  readonly environment: Context["environment"];
  readonly risk: Risk;
  readonly policyRevision: string;
  readonly grantRevision: string;
  readonly notes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly digest: Sha256;
}

export interface RotationResult {
  readonly planDigest: Sha256;
  /**
   * `refused`: nothing changed. `unknown`: either value may be in use. `unhealthy`: the new one
   * is in use and the Worker is not well, so go back with `undo`.
   */
  readonly status: "rotated" | "refused" | "unknown" | "unhealthy";
  readonly evidenceClass: "synthetic";
}

export interface RotatorPorts {
  readonly secrets: readonly RegisteredSecret[];
  readonly vault: VaultIndex;
  readonly channel: SecretChannel;
  readonly health: (worker: ResourceRef) => Promise<"healthy" | "unhealthy" | "unknown">;
  readonly authorizer: Authorizer;
  readonly approvals: ApprovalGate;
  readonly audit: AuditSink;
  readonly clock: Clock;
}

const OPERATION = "workers.secrets.put";
/** The old value must stay usable at least this long, so that there is a way back. */
const KEPT_DAYS = 7;
/** How long a value that was signed for may take to arrive. */
const ARRIVAL_MS = 30_000;

const checkRequest = compileSchema<RotationRequest>(
  closed({
    worker: RESOURCE_REF_SCHEMA,
    secretAlias: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,62}$" },
    vaultRef: EVIDENCE_REF,
    previousRef: { anyOf: [EVIDENCE_REF, { type: "null" }] },
  }),
);
const checkEntry = compileSchema<VaultEntry>(
  closed({
    ...{ resource: RESOURCE_REF_SCHEMA, secretAlias: { type: "string", maxLength: 63 } },
    ...{ isUsable: { type: "boolean" }, isInUse: { type: "boolean" }, keptUntil: INSTANT },
  }),
);

/** Names the plan as well, so that a later reading is not taken for one of another plan. */
const startOf = ({ digest, secretAlias, previousRef }: RotationPlan) =>
  structuredDigest("cloudflare-secret-start/v1", { plan: digest, secretAlias, previousRef });

const denied = (reason: string) => new ConnectorError("policy_denied", reason);
const digestOf = (plan: Omit<RotationPlan, "digest">) =>
  structuredDigest("cloudflare-secret-rotation/v2", plan);

/** What the owner approves. */
export const rotationApproval = (plan: RotationPlan, approvalRef: string): ApprovalUse => ({
  approvalRef,
  binding: {
    ...{ planDigest: plan.digest, projectKey: plan.projectKey, requestedBy: plan.requestedBy },
    ...{ environment: plan.environment, risk: plan.risk },
    steps: [
      {
        ...{ operationId: OPERATION, target: plan.worker },
        // The value is not in it, only which one it is.
        requestDigest: requestDigest({
          ...{ operationId: OPERATION, target: plan.worker, params: {}, files: [] },
          body: { secretAlias: plan.secretAlias, vaultRef: plan.vaultRef },
        }),
      },
    ],
    ...{ policyRevision: plan.policyRevision, grantRevision: plan.grantRevision },
    expiresAt: plan.expiresAt,
  },
});

/**
 * Plans and simulates the rotation of a secret. It belongs to the owner's desk. A model may see
 * the plan, but its tools take neither a vault reference nor a value.
 */
export class SecretRotator {
  readonly #ports: RotatorPorts;
  readonly #descriptor: OperationDescriptor;
  readonly #busy = new Set<string>();
  /** Plans whose approval is being used right now. */
  readonly #checked = new Map<Sha256, Context>();

  constructor(ports: RotatorPorts) {
    this.#ports = ports;
    this.#descriptor = MANIFEST.get(OPERATION).descriptor;
  }

  async plan(context: Context, value: RotationRequest): Promise<RotationPlan> {
    requireContext(context);
    const request = checkRequest(ownCopy(value));
    const secret = this.#registered(context, request);
    const decision = await this.#authorize(context, PLAN_OPERATION, request.worker, null);
    const problems = await this.#problems(context, request, secret.name);
    if (problems.length > 0) throw ineligible(problems);
    const now = this.#ports.clock.now();
    const plan: Omit<RotationPlan, "digest"> = {
      ...{ schema: "SecretRotationPlan", version: 2, ...request, name: secret.name },
      ...{ operationId: OPERATION, manifestDigest: MANIFEST.digest, evidenceClass: "synthetic" },
      ...{ projectKey: context.projectKey, requestedBy: context.principalId },
      ...{ requestId: context.requestId, environment: context.environment },
      risk: effectiveRisk(this.#descriptor.risk, context.environment),
      ...{ policyRevision: decision.policyRevision, grantRevision: decision.grantRevision },
      notes: [
        "the new value is in use at once, for all traffic",
        "neither the provider nor this connector can show that the value is the right one",
        request.previousRef === null
          ? "there was no such secret; removing it again is not offered"
          : "keep the old value until its last user is known to have moved",
      ],
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DEFAULT_PLAN_MS).toISOString(),
    };
    return { ...plan, digest: digestOf(plan) };
  }

  /** A plan that puts the old value back. It needs an approval of its own. */
  async undo(context: Context, given: RotationPlan): Promise<RotationPlan> {
    const plan = ownCopy(given);
    this.#requirePlan(context, plan);
    const { worker, secretAlias, vaultRef, previousRef } = plan;
    if (previousRef === null) {
      throw new ConnectorError("conflict", "there was no secret before, so nothing to go back to");
    }
    return this.plan(context, {
      ...{ worker, secretAlias, vaultRef: previousRef, previousRef: vaultRef },
    });
  }

  /** Runs an approved plan against the fixture channel, once. */
  async run(context: Context, given: RotationPlan, approvalRef: string): Promise<RotationResult> {
    requireContext(context);
    const plan = ownCopy(given);
    const { channel, approvals, clock, health } = this.#ports;
    if (channel.live) {
      throw new ConnectorError("operation_disabled", "secrets change only against a fixture");
    }
    this.#requirePlan(context, plan);
    if (plan.requestedBy !== context.principalId) throw denied("the plan is somebody else's");
    if (plan.manifestDigest !== MANIFEST.digest) {
      throw new ConnectorError("plan_mismatch", "the plan was made with another manifest");
    }
    if (clock.now() >= Date.parse(plan.expiresAt)) {
      throw new ConnectorError("approval_invalid", "the plan has expired");
    }
    const key = refKey(plan.worker);
    if (this.#busy.has(key)) throw new ConnectorError("conflict", "the Worker is being changed");
    this.#busy.add(key);
    try {
      const { worker, secretAlias, vaultRef, previousRef, name } = plan;
      const request = { worker, secretAlias, vaultRef, previousRef };
      this.#requireSame(plan, await this.#authorize(context, PLAN_OPERATION, worker, null));
      const problems = await this.#problems(context, request, name);
      if (problems.length > 0) {
        throw new ConnectorError("stale_state", "the plan is no longer eligible");
      }
      const use = rotationApproval(plan, approvalRef);
      this.#checked.set(plan.digest, context);
      try {
        this.#requireSame(plan, await this.#ask(() => approvals.consume(context, use)));
      } finally {
        this.#checked.delete(plan.digest);
      }
      this.#requireSame(plan, await this.#authorize(context, this.#descriptor, worker, use));

      const startedAt = this.#time();
      const record = (kind: ActivityEvent["kind"], status: ActivityEvent["status"]) =>
        this.#record(context, plan, approvalRef, { kind, status, startedAt });
      await record("intent", "pending");
      const answer = await channel
        .put(context, { worker, name, vaultRef, approval: use })
        .catch(() => "unknown" as const);
      const result = (status: RotationResult["status"]): RotationResult => ({
        ...{ planDigest: plan.digest, status, evidenceClass: "synthetic" },
      });
      const isStored = (answer as unknown) === "stored";
      const isRefused = (answer as unknown) === "refused";
      try {
        await record("result", isStored ? "ok" : isRefused ? "failed" : "unknown");
      } catch {
        // Without a record nobody can tell later which value is in use.
        return result(isRefused ? "refused" : "unknown");
      }
      if (!isStored) return result(isRefused ? "refused" : "unknown");
      const state = await health(worker).catch(() => "unknown" as const);
      return result(state === "healthy" ? "rotated" : "unhealthy");
    } finally {
      this.#busy.delete(key);
    }
  }

  /**
   * For `planIsCurrent` of `identity`, beside the one of the planner, which does not know these
   * plans. True only while `run` uses the approval, right after it checked everything again.
   */
  planIsCurrent(context: Context, digest: Sha256): Promise<boolean> {
    const own = this.#checked.get(digest);
    return Promise.resolve(
      own?.projectKey === context.projectKey &&
        own.principalId === context.principalId &&
        own.environment === context.environment &&
        own.requestId === context.requestId,
    );
  }

  /**
   * Finds out how a run ended that answered `unknown` or was interrupted. It sends nothing. Until
   * then policy refuses every other change of the Worker. `refused` means that the old value is in
   * use, and a new plan is needed. It stays `unknown` while the channel cannot tell, and while a
   * value that was signed for may still arrive.
   */
  async settle(
    context: Context,
    given: RotationPlan,
    approvalRef: string,
  ): Promise<RotationResult> {
    requireContext(context);
    const plan = ownCopy(given);
    const { channel, audit, health } = this.#ports;
    if (channel.live) {
      throw new ConnectorError("operation_disabled", "secrets change only against a fixture");
    }
    this.#requirePlan(context, plan);
    const { worker, name, vaultRef, previousRef } = plan;
    const key = refKey(worker);
    if (this.#busy.has(key)) throw new ConnectorError("conflict", "the Worker is being changed");
    this.#busy.add(key);
    try {
      const decision = await this.#authorize(context, PLAN_OPERATION, worker, null);
      const result = (status: RotationResult["status"]): RotationResult => ({
        ...{ planDigest: plan.digest, status, evidenceClass: "synthetic" },
      });
      const { policyRevision, grantRevision } = decision;
      const seen = { ...plan, policyRevision, grantRevision };
      const record = (status: ActivityEvent["status"]) =>
        this.#record(context, seen, approvalRef, {
          ...{ kind: "reconciliation", status, startedAt: this.#time() },
        });
      // Nothing is signed after the plan has expired. Until then, and a moment longer, a value may
      // be on its way. Asked before looking, because looking can take a while.
      const isOver = this.#ports.clock.now() >= Date.parse(plan.expiresAt) + ARRIVAL_MS;
      const found = await channel.inUse(context, { worker, name }).catch(() => null);
      if (found === vaultRef) {
        await record("ok");
        const state = await health(worker).catch(() => "unknown" as const);
        return result(state === "healthy" ? "rotated" : "unhealthy");
      }
      const isOld =
        previousRef === null
          ? found === null &&
            (await channel.names(context, worker).then(
              (names) => !names.includes(name),
              () => false,
            ))
          : found === previousRef;
      if (!isOld) return result("unknown");
      // If nothing was signed, the log closes the change itself, also for a sender that slept.
      const isUnsent = await Promise.resolve(
        audit.closeUnsent?.({
          ...{ context, approvalRef, planDigest: plan.digest, operationId: OPERATION },
          ...{ target: worker, beforeDigest: startOf(plan) },
        }),
      ).catch(() => {
        throw new ConnectorError("audit_unavailable", "the log cannot tell what was sent");
      });
      if (isUnsent === true) return result("refused");
      // It was signed, so the value may have arrived after somebody looked.
      if (!isOver) return result("unknown");
      await record("failed");
      return result("refused");
    } finally {
      this.#busy.delete(key);
    }
  }

  #registered(context: Context, { worker, secretAlias }: RotationRequest): RegisteredSecret {
    if (worker.environment !== context.environment) {
      throw denied("the target is in another environment");
    }
    const found = this.#ports.secrets.find(
      (one) => refKey(one.worker) === refKey(worker) && one.alias === secretAlias,
    );
    if (worker.kind !== "worker" || found === undefined) {
      throw denied("this secret is not registered for rotation");
    }
    return found;
  }

  async #problems(context: Context, request: RotationRequest, name: string): Promise<string[]> {
    const { vault, channel, clock } = this.#ports;
    const { worker, secretAlias, vaultRef, previousRef } = request;
    const now = clock.now();
    const find = async (ref: string, what: "new" | "old"): Promise<string[]> => {
      const entry = await lookUp(() => vault.describe(ref), checkEntry);
      if (entry === null || !isAbout(entry, worker) || entry.secretAlias !== secretAlias) {
        return [`the vault has no ${what} value for this secret`];
      }
      const isKept = -daysSince(entry.keptUntil, now) >= KEPT_DAYS;
      return [
        ...(entry.isUsable ? [] : [`the ${what} value cannot be used`]),
        ...(what === "old" && !entry.isInUse ? ["the old value is not the one in use"] : []),
        ...(isKept ? [] : [`the ${what} value is kept for less than ${KEPT_DAYS} days`]),
      ];
    };
    const problems = await find(vaultRef, "new");
    if (previousRef !== null) problems.push(...(await find(previousRef, "old")));
    if (vaultRef === previousRef) problems.push("the new value is the old one");
    const names = await channel.names(context, worker).catch(() => {
      throw new ConnectorError("provider_unavailable", "the names of the secrets are not known");
    });
    if (names.includes(name) && previousRef === null) {
      problems.push("the secret exists, and no old value was named to go back to");
    }
    if (!names.includes(name) && previousRef !== null)
      problems.push("the Worker has no such secret");
    return problems;
  }

  #requirePlan(context: Context, { digest, ...content }: RotationPlan): void {
    let isWhole = false;
    try {
      isWhole = digestOf(content) === digest;
    } catch {
      // Not a plan at all.
    }
    if (!isWhole) throw new ConnectorError("plan_mismatch", "the plan was changed");
    const isOurs =
      content.projectKey === context.projectKey && content.environment === context.environment;
    if (!isOurs) throw denied("the plan is for another project or environment");
    if (this.#registered(context, content).name !== content.name) {
      throw new ConnectorError("stale_state", "the secret was registered anew");
    }
  }

  async #ask(ask: () => Promise<AuthorizationDecision>): Promise<AuthorizationDecision> {
    let decision: AuthorizationDecision;
    try {
      decision = await ask();
    } catch {
      throw denied("policy did not answer");
    }
    if ((decision.allowed as unknown) !== true) throw denied("policy refused");
    return decision;
  }

  #authorize(
    context: Context,
    descriptor: OperationDescriptor,
    target: ResourceRef,
    approval: ApprovalUse | null,
  ) {
    const { authorizer } = this.#ports;
    return this.#ask(() => authorizer.authorize({ context, descriptor, target, approval }));
  }

  #requireSame(plan: RotationPlan, decision: AuthorizationDecision): void {
    const isSame =
      decision.policyRevision === plan.policyRevision &&
      decision.grantRevision === plan.grantRevision;
    if (!isSame) throw new ConnectorError("approval_invalid", "the policy or the grant changed");
  }

  #time = () => new Date(this.#ports.clock.now()).toISOString();

  async #record(
    context: Context,
    plan: RotationPlan,
    approvalRef: string,
    event: Pick<ActivityEvent, "kind" | "status" | "startedAt">,
  ): Promise<void> {
    const codes: Partial<Record<ActivityEvent["status"], ErrorCode>> = {
      ...{ failed: "provider_rejected", unknown: "mutation_uncertain" },
    };
    const { worker: target, secretAlias, vaultRef } = plan;
    try {
      await this.#ports.audit.append({
        ...event,
        ...{ projectKey: context.projectKey, principalId: context.principalId },
        ...{ environment: context.environment, requestId: context.requestId },
        ...{ operationId: OPERATION, target, approvalRef, planDigest: plan.digest, attempt: 1 },
        // Settling can be done under a newer manifest than the plan names.
        ...{ operationVersion: this.#descriptor.version, manifestDigest: MANIFEST.digest },
        argumentDigest: structuredDigest("cloudflare-secret-reference/v1", {
          ...{ secretAlias, vaultRef },
        }),
        ...{ policyRevision: plan.policyRevision, grantRevision: plan.grantRevision },
        ...{ errorCode: codes[event.status] ?? null, providerRequestId: null },
        ...{ beforeDigest: startOf(plan), afterDigest: null },
        finishedAt: event.kind === "intent" ? null : this.#time(),
        evidenceClass: "synthetic",
      });
    } catch {
      throw new ConnectorError("audit_unavailable", "the rotation was not recorded");
    }
  }
}
