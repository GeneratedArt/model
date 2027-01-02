import { type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type ActivityEvent,
  type AuditSink,
  type Clock,
  ConnectorError,
  type Context,
  isMutation,
  type Outcome,
  parseDescriptor,
  requireContext,
} from "../../core/contracts/index.ts";
import {
  type Adapter,
  type AdmittedCall,
  dispatch,
  type DispatchPorts,
  refusal,
  type Rule,
  type ToolDescriptor,
  type ToolListing,
} from "../registry/index.ts";
import type { Log } from "./log.ts";

/** What the host supplies. None of it has a default, so nothing connects by accident. */
export interface ConnectorPorts extends DispatchPorts {
  readonly clock: Clock;
  readonly audit: AuditSink;
  readonly log: Log;
}

export interface ConnectorLimits {
  /** Calls running at the same time. One more is refused, not queued. */
  readonly concurrentCalls: number;
  /** How long a receipt may take to become durable. */
  readonly auditMs: number;
  /** How long `close` waits for calls to settle. */
  readonly closeMs: number;
}
export const DEFAULT_LIMITS: ConnectorLimits = {
  concurrentCalls: 8,
  auditMs: 1_000,
  closeMs: 2_000,
};

export interface ReadScope {
  readonly tools: readonly ToolListing[];
  readonly registryRevision: Sha256;
  readonly grantRevision: string;
  readonly remainingMs: number;
}

export interface ReadReview {
  readonly state: "admissible" | "denied";
  readonly reason: Rule | null;
  readonly receipt: Awaited<ReturnType<AuditSink["append"]>> | null;
}

/** Register explicitly as a local origin when verifying the shadow audit chain. */
export const SHADOW_READ_OPERATION = Object.freeze(
  parseDescriptor({
    id: "tool.shadow.review_read",
    version: 1,
    transport: "local",
    method: null,
    path: null,
    scope: "none",
    targetKind: null,
    risk: "READ",
    dataClass: "metadata",
    pagination: { mode: "single", maxPageSize: null },
    permissionCandidates: [],
    entitlement: null,
    sourceRevision: null,
    disabledReason: null,
  }),
);

/** The digest recorded when the arguments never became a checked input. */
const UNCHECKED = structuredDigest("cloudflare/tool-input-unchecked/v1", null);

const approvalIn = (input: unknown): string | null => {
  const ref = (input as Record<string, unknown>)["approvalRef"];
  return typeof ref === "string" ? ref : null;
};

/**
 * The connector inside an application. The MCP server is a thin front for the same two calls,
 * so nothing is allowed there that is refused here.
 */
export class Connector {
  readonly #ports: ConnectorPorts;
  readonly #limits: ConnectorLimits;
  readonly #running = new Set<{ stop: AbortController; settled: Promise<unknown> }>();
  /** Adapters at work. One can outlive its call, and then keeps the place of it. */
  readonly #working = new Set<Promise<unknown>>();
  #abandoned = 0;
  #closing = false;

  constructor(ports: ConnectorPorts, limits: ConnectorLimits = DEFAULT_LIMITS) {
    this.#ports = ports;
    this.#limits = limits;
  }

  get running(): number {
    return this.#running.size;
  }

  /** The tools this caller could use now. */
  tools(context: Context): ToolListing[] {
    const { registry, clock, adapterFor } = this.#ports;
    const grant = this.#ports.grant(context);
    if (this.#closing || !grant) return [];
    if (grant.projectKey !== context.projectKey || grant.principalId !== context.principalId)
      return [];
    return registry
      .discover(grant, context.environment, clock.now())
      .filter(({ name }) => adapterFor(name) !== undefined);
  }

  /** The current read catalogue for a host-authenticated model session. */
  readScope(context: Context): ReadScope | null {
    requireContext(context);
    const { registry, clock } = this.#ports;
    const now = clock.now();
    const remainingMs = Date.parse(context.deadline) - now;
    if (this.#closing || remainingMs <= 0) return null;
    const grant = this.#ports.grant(context);
    if (
      !grant ||
      grant.projectKey !== context.projectKey ||
      grant.principalId !== context.principalId
    )
      return null;
    const tools = registry
      .discover(grant, context.environment, now)
      .filter(
        ({ name }) =>
          registry.get(name)?.descriptor.risk === "READ" &&
          this.#ports.adapterFor(name) !== undefined,
      );
    return {
      tools,
      registryRevision: registry.revision,
      grantRevision: grant.revision,
      remainingMs,
    };
  }

  /**
   * Exercise the same schema and call/release policy as MCP dispatch. The sole adapter
   * used here acknowledges the check locally. It cannot reach the credential broker or provider.
   */
  async reviewRead(
    context: Context,
    scope: ReadScope,
    tool: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<ReadReview> {
    const deny = (reason: Rule, receipt: ReadReview["receipt"] = null): ReadReview => ({
      state: "denied",
      reason,
      receipt,
    });
    const current = this.readScope(context);
    if (!current || current.grantRevision !== scope.grantRevision) return deny("not_granted");
    if (current.registryRevision !== scope.registryRevision) return deny("stale_registry");
    if (
      !scope.tools.some(({ name }) => name === tool) ||
      !current.tools.some(({ name }) => name === tool)
    )
      return deny("not_granted");
    if (signal?.aborted) return deny("cancelled");
    const ports = this.#ports;
    const started = ports.clock.now();
    const deadline = new AbortController();
    const disarm = ports.clock.after(Math.max(0, Date.parse(context.deadline) - started), () => {
      deadline.abort("deadline_exceeded");
    });
    const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    try {
      const { rule, inputDigest, policyRevision, grantRevision } = await dispatch(
        {
          ...ports,
          grant: (caller) => {
            const grant = ports.grant(caller);
            return !this.#closing && grant?.revision === scope.grantRevision ? grant : null;
          },
          adapterFor: (id) =>
            id === tool ? async () => refusal("operation_disabled", ports, tool) : undefined,
        },
        context,
        { tool, input, expectedRevision: scope.registryRevision },
        stop,
      );
      const reason = rule ?? (stop.aborted ? "cancelled" : null);
      const known = ports.registry.get(tool)?.descriptor;
      const error = reason === null ? null : refusal(reason, ports, tool);
      const receipt = await this.#store({
        ...this.#common(context, known, started),
        operationId: SHADOW_READ_OPERATION.id,
        operationVersion: SHADOW_READ_OPERATION.version,
        manifestDigest: null,
        kind: "decision",
        argumentDigest: structuredDigest("cloudflare-shadow-input/v1", {
          tool,
          toolVersion: known?.version ?? null,
          registryRevision: scope.registryRevision,
          inputDigest,
        }),
        approvalRef: null,
        policyRevision,
        grantRevision,
        attempt: 0,
        status: error?.status ?? "ok",
        errorCode: error?.error?.code ?? null,
        providerRequestId: null,
        finishedAt: new Date(ports.clock.now()).toISOString(),
      }).catch(() => null);
      if (receipt === null) return deny("audit_unavailable");
      if (reason !== null) return deny(reason, receipt);
      if (stop.aborted || this.#closing) return deny("cancelled", receipt);
      const released = this.readScope(context);
      if (
        released?.grantRevision !== scope.grantRevision ||
        !released.tools.some(({ name }) => name === tool)
      )
        return deny("not_granted", receipt);
      return { state: "admissible", reason: null, receipt };
    } finally {
      disarm();
    }
  }

  /** Runs one tool. Every failure is an outcome, and it never throws. */
  async invoke(
    tool: string,
    input: unknown,
    context: Context,
    signal?: AbortSignal,
  ): Promise<Outcome<unknown>> {
    try {
      requireContext(context);
    } catch {
      // Nobody is known to have asked, so there is no one to write a receipt about.
      return this.#turnAway("no_context", tool);
    }
    if (this.#closing) return this.#turnAway("shutting_down", tool);
    if (this.#running.size + this.#abandoned >= this.#limits.concurrentCalls)
      return this.#turnAway("too_many_calls", tool);

    const stop = new AbortController();
    const cancel = () => {
      stop.abort("cancelled");
    };
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const left = Date.parse(context.deadline) - this.#ports.clock.now();
    const disarm = this.#ports.clock.after(Number.isFinite(left) ? Math.max(0, left) : 0, () => {
      stop.abort("deadline_exceeded");
    });
    const settled = this.#run(tool, input, context, stop.signal);
    const entry = { stop, settled };
    this.#running.add(entry);
    try {
      return await settled;
    } finally {
      this.#running.delete(entry);
      disarm();
      signal?.removeEventListener("abort", cancel);
    }
  }

  /** Stops new calls, ends running ones and waits a bounded time. True if no adapter is left. */
  async close(): Promise<boolean> {
    this.#closing = true;
    const running = [...this.#running];
    for (const { stop } of running) stop.abort("shutting_down");
    let disarm = () => {};
    const late = new Promise<false>((resolve) => {
      disarm = this.#ports.clock.after(this.#limits.closeMs, () => {
        resolve(false);
      });
    });
    const all = Promise.allSettled([
      ...running.map(({ settled }) => settled),
      ...this.#working,
    ]).then(() => true);
    const clean = await Promise.race([all, late]);
    disarm();
    if (!clean) this.#ports.log("close_timed_out", { calls: this.#running.size + this.#abandoned });
    return clean;
  }

  async #run(tool: string, input: unknown, context: Context, signal: AbortSignal) {
    const ports = this.#ports;
    const startedAt = ports.clock.now();
    const known = ports.registry.get(tool)?.descriptor;
    let ran = false as boolean;
    let working = false as boolean;
    let ended = false as boolean;
    const adapterFor = (id: string): Adapter | undefined => {
      const adapter = ports.adapterFor(id);
      if (!adapter) return undefined;
      const noted: Adapter = async (call, s) => {
        ran = working = true;
        const work = (async () => adapter(call, s))();
        this.#working.add(work);
        try {
          return await work;
        } finally {
          this.#working.delete(work);
          working = false;
          if (ended) this.#abandoned--;
        }
      };
      return (call, s) => this.#withIntent(noted, call, s, startedAt);
    };
    const result = await dispatch({ ...ports, adapterFor }, context, { tool, input }, signal);
    ended = true;
    if (working) this.#abandoned++;
    const { outcome, reachedAdapter, inputDigest } = result;
    if (result.hidden > 0) ports.log("provider_ids_hidden", { count: result.hidden });
    try {
      await this.#store({
        ...this.#common(context, known, startedAt),
        kind: reachedAdapter ? "result" : "decision",
        argumentDigest: inputDigest ?? UNCHECKED,
        approvalRef: inputDigest ? approvalIn(input) : null,
        policyRevision: result.policyRevision,
        grantRevision: result.grantRevision,
        status: outcome.status,
        errorCode: outcome.error?.code ?? null,
        providerRequestId: outcome.provenance.providerRequestId,
        finishedAt: new Date(ports.clock.now()).toISOString(),
      });
      return outcome;
    } catch {
      ports.log("audit_unavailable", { requestId: context.requestId });
      // A refusal stands without its receipt. An answer does not leave without one.
      if (!ran) return outcome;
      const rule = known && isMutation(known.risk) ? "outcome_unknown" : "audit_unavailable";
      return refusal(rule, ports, tool, { reachedAdapter, provenance: outcome.provenance });
    }
  }

  /** For a write, the intent is durable before the adapter hears of the call. */
  async #withIntent(adapter: Adapter, call: AdmittedCall, signal: AbortSignal, startedAt: number) {
    const { descriptor } = call.tool;
    const { id, risk } = descriptor;
    if (!isMutation(risk)) return adapter(call, signal);
    try {
      await this.#store({
        ...this.#common(call.context, descriptor, startedAt),
        kind: "intent",
        argumentDigest: call.inputDigest,
        approvalRef: approvalIn(call.input),
        policyRevision: call.policyRevision,
        grantRevision: call.grantRevision,
        status: "pending",
        errorCode: null,
        providerRequestId: null,
        finishedAt: null,
      });
    } catch {
      return refusal("audit_unavailable", this.#ports, id);
    }
    // The call may have been stopped while the intent was written.
    return signal.aborted ? refusal("cancelled", this.#ports, id) : adapter(call, signal);
  }

  #common(
    { projectKey, principalId, environment, requestId }: Context,
    tool: ToolDescriptor | undefined,
    at: number,
  ) {
    return {
      ...{ projectKey, principalId, environment, requestId },
      // The same words as in the provenance of a refusal.
      operationId: tool ? `tool.${tool.id}` : "tool.unknown",
      operationVersion: tool?.version ?? 1,
      manifestDigest: this.#ports.registry.manifestDigest,
      // Receipts of the adapter name the targets. One tool can concern several.
      ...{ target: null, planDigest: null, beforeDigest: null, afterDigest: null },
      attempt: 1,
      startedAt: new Date(at).toISOString(),
      evidenceClass: this.#ports.evidenceClass,
    };
  }

  /** Waits for the log, but not forever. */
  async #store(event: ActivityEvent): ReturnType<AuditSink["append"]> {
    let disarm = () => {};
    const late = new Promise<never>((_, reject) => {
      disarm = this.#ports.clock.after(this.#limits.auditMs, () => {
        reject(new ConnectorError("audit_unavailable", "too slow"));
      });
    });
    try {
      return await Promise.race([this.#ports.audit.append(event), late]);
    } finally {
      disarm();
    }
  }

  /** A call that is not even looked at. It leaves no receipt, so a flood cannot fill the log. */
  #turnAway(rule: Rule, tool: string): Outcome<never> {
    this.#ports.log("call_turned_away", { rule });
    return refusal(rule, this.#ports, tool);
  }
}
