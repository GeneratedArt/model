import { type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type Clock,
  compileSchema,
  ConnectorError,
  type Context,
  refKey,
  requireContext,
  type ResourceRef,
  RESOURCE_REF_SCHEMA,
} from "../../core/contracts/index.ts";
import { instant, object, oneOf } from "../../mcp/registry/catalogue/build.ts";
import { type Chained, checkChain, type EventLog, sealEvent } from "../workflow/log.ts";
import { type Allowlist, allowlistDigest, parseAllowlist, type Rule } from "./allowlist.ts";
import { holds, type PersonDecision, type Revisions } from "./gates.ts";

/** One reading. It has no text, so nothing in it can speak to anybody. */
export interface Signal {
  readonly metric: string;
  readonly target: ResourceRef;
  /** Null if the source could not measure it. That is not zero. */
  readonly value: number | null;
  readonly observedAt: string;
  readonly alert: "none" | "warning" | "severe";
}
const checkSignal = compileSchema<Signal>(
  object({
    metric: { type: "string", maxLength: 80, pattern: "^[a-z][a-z0-9_.-]{0,79}$" },
    target: RESOURCE_REF_SCHEMA,
    value: { type: ["number", "null"] },
    observedAt: instant,
    alert: oneOf("none", "warning", "severe"),
  }),
);

export type StopReason =
  | "not_started"
  | "restarted"
  | "emergency"
  | "denied"
  | "severe_alert"
  | "stale_metric"
  | "stale_approval"
  | "drift"
  | "budget_spent"
  | "conflicting_lease"
  | "postcheck_failed"
  | "action_failed"
  | "action_uncertain"
  | "source_failed"
  | "log_unavailable";

/** Something that would have been done. In shadow mode that is all that happens. */
export interface Proposal {
  readonly id: string;
  readonly ruleId: string;
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly metric: string;
  readonly value: number;
  readonly observedAt: string;
}

export type AutonomyFact =
  /** `decided` counts the rules that had one usable reading, `unknown` the others. */
  | { readonly kind: "looked"; readonly decided: number; readonly unknown: number }
  | { readonly kind: "proposed"; readonly proposal: Proposal }
  | { readonly kind: "rehearsal_started"; readonly proposalId: string }
  | {
      readonly kind: "rehearsal_ended";
      readonly proposalId: string;
      readonly result: "applied" | "not_applied";
    }
  | { readonly kind: "postcheck"; readonly proposalId: string; readonly passed: boolean }
  | { readonly kind: "rule_revoked"; readonly ruleId: string }
  | { readonly kind: "stopped"; readonly reason: StopReason }
  | { readonly kind: "restored"; readonly allowlist: Sha256; readonly approvedBy: string };

export interface AutonomyEvent extends Chained {
  readonly happened: AutonomyFact;
}
export const AUTONOMY_LOG = "cloudflare/autonomy-event/v1";

export interface AutonomyPorts {
  readonly projectKey: string;
  readonly clock: Clock;
  readonly log: EventLog<AutonomyEvent>;
  /** Whether the readings are real. Each event says so. */
  readonly evidenceClass: "synthetic" | "observed";
  /** The controller's own identity. */
  readonly context: Context;
  readonly riskOf: (operationId: string) => string | null;
  readonly revisions: () => Revisions;
  readonly signals: (rules: readonly Rule[], signal: AbortSignal) => Promise<readonly unknown[]>;
  /** The owner's approval of exactly this digest, or null. Asked again before each action. */
  readonly approvalOf: (digest: Sha256) => Promise<PersonDecision | null>;
  /** Whether the principal may restart the controller. */
  readonly isOwner: (context: Context) => boolean;
  /** Policy. Anything but `true` is a denial. */
  readonly allows: (context: Context, rule: Rule) => Promise<boolean>;
  /** Null if somebody else works on the resource. */
  readonly lease: (
    target: ResourceRef,
  ) => Promise<{ readonly release: () => Promise<void> } | null>;
  /** Fixtures only. There is no other executor. */
  readonly rehearsal: {
    readonly synthetic: true;
    run(proposal: Proposal, signal: AbortSignal): Promise<"done" | "failed" | "unknown">;
    look(proposal: Proposal): Promise<"applied" | "not_applied" | "unknown">;
    check(name: string, proposal: Proposal): Promise<boolean | null>;
  };
}

export interface AutonomyStatus {
  readonly stopped: StopReason | null;
  /** The digest a restart has to name, so that nobody restarts what they have not seen. */
  readonly stopRef: string | null;
  readonly uncertain: readonly string[];
  /** Rehearsals that took effect and were not checked afterwards. */
  readonly unchecked: readonly string[];
  readonly revokedRules: readonly string[];
}

export interface Look {
  readonly proposals: readonly Proposal[];
  readonly stopped: StopReason | null;
  /** Readings without a value and rules without a reading. */
  readonly unknown: number;
}

/** How long the controller waits for one answer of a port. */
export const ANSWER_MS = 30_000;

/**
 * A port that never answers would hold up every later call, also a restart. Too late is a
 * failure, which the callers treat like any other: no approval, no lease, an uncertain action.
 */
function withLimits(ports: AutonomyPorts): AutonomyPorts {
  const { clock, signals, approvalOf, allows, lease, rehearsal } = ports;
  const limited = <T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const late = new AbortController();
      const cancel = clock.after(ANSWER_MS, () => {
        late.abort();
        reject(new ConnectorError("deadline_exceeded", "a port did not answer in time"));
      });
      Promise.resolve()
        .then(() => call(late.signal))
        .finally(cancel)
        .then(resolve, reject);
    });
  return {
    ...ports,
    signals: (rules, signal) => limited((late) => signals(rules, AbortSignal.any([signal, late]))),
    approvalOf: (digest) => limited(() => approvalOf(digest)),
    allows: (context, rule) => limited(() => allows(context, rule)),
    lease: async (target) => {
      const got = await limited(async (late) => {
        const taken = await lease(target);
        // Nobody waits for it any more, so nobody would give it back.
        if (late.aborted) await taken?.release();
        return taken;
      });
      return got && { release: () => limited(() => got.release()) };
    },
    rehearsal: {
      synthetic: rehearsal.synthetic,
      run: (proposal, signal) =>
        limited((late) => rehearsal.run(proposal, AbortSignal.any([signal, late]))),
      look: (proposal) => limited(() => rehearsal.look(proposal)),
      check: (name, proposal) => limited(() => rehearsal.check(name, proposal)),
    },
  };
}

/**
 * Watches readings and says what a rule would do. It starts stopped, stops at the first doubt
 * and starts again only by an owner. It has no method that changes its rules, limits or
 * approvals, and none that reaches a provider.
 */
export class ShadowController {
  readonly #ports: AutonomyPorts;
  readonly #allowlist: Allowlist;
  readonly #digest: Sha256;
  readonly #revoked = new Set<string>();
  readonly #proposals = new Map<string, { proposal: Proposal; at: number; used: boolean }>();
  /** Rehearsals that began and have no known result. */
  readonly #open = new Map<string, Proposal>();
  /** Rehearsals that took effect and whose check has no stored answer. */
  readonly #unchecked = new Map<string, Proposal>();
  /** Calls to `run` that have not come back, also those nobody waits for any more. */
  readonly #running = new Set<string>();
  #leases = new Map<string, () => Promise<void>>();
  #stopped: StopReason | null = "not_started";
  #stopRef: string;
  #halt = new AbortController();
  #sequence = 0;
  #last: Sha256 | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #writes: Promise<unknown> = Promise.resolve();

  constructor(ports: AutonomyPorts, allowlist: unknown, events: readonly AutonomyEvent[] = []) {
    const { rehearsal } = ports;
    const run: typeof rehearsal.run = async (proposal, signal) => {
      this.#running.add(proposal.id);
      try {
        return await rehearsal.run(proposal, signal);
      } finally {
        this.#running.delete(proposal.id);
      }
    };
    const look: typeof rehearsal.look = (proposal) => rehearsal.look(proposal);
    const check: typeof rehearsal.check = (name, proposal) => rehearsal.check(name, proposal);
    const { synthetic } = rehearsal;
    const tracked = { ...ports, rehearsal: { synthetic, run, look, check } };
    this.#ports = Object.freeze(withLimits(tracked));
    this.#allowlist = parseAllowlist(allowlist, ports.riskOf);
    this.#digest = allowlistDigest(this.#allowlist);
    this.#own(ports.context);
    if (this.#allowlist.projectKey !== ports.projectKey)
      throw new ConnectorError("policy_denied", "the allowlist is of another project");
    if ((ports.rehearsal.synthetic as unknown) !== true)
      throw new ConnectorError("operation_disabled", "only a simulated executor is allowed");
    checkChain(AUTONOMY_LOG, events, ports.projectKey);
    for (const event of events) this.#apply(event);
    // Whatever the log says last: a process that was gone does not know what it missed.
    this.#stopped = events.length > 0 ? "restarted" : "not_started";
    this.#stopRef = this.#refFor(this.#stopped);
  }

  status(context: Context): AutonomyStatus {
    this.#own(context);
    return {
      stopped: this.#stopped,
      stopRef: this.#stopped === null ? null : this.#stopRef,
      uncertain: [...this.#open.keys()],
      unchecked: [...this.#unchecked.keys()],
      revokedRules: [...this.#revoked],
    };
  }

  /**
   * Stops now. It needs only the project, does not wait for anything and holds even if it
   * cannot be stored. The result says whether it was.
   */
  async stop(context: Context): Promise<{ readonly stored: boolean }> {
    this.#own(context);
    return { stored: await this.#stop("emergency", context) };
  }

  /** Takes a rule away for good. A new list with a new approval is the only way back. */
  async revoke(context: Context, ruleId: string): Promise<void> {
    this.#own(context);
    if (!this.#allowlist.rules.some((r) => r.id === ruleId))
      throw new ConnectorError("not_found", "no such rule");
    this.#revoked.add(ruleId);
    await this.#store({ kind: "rule_revoked", ruleId }, context);
  }

  /** An owner starts it, for the stop they looked at and with a valid approval of the list. */
  restore(context: Context, stopRef: string): Promise<void> {
    return this.#one(async () => {
      this.#own(context);
      const refuse = (code: "policy_denied" | "conflict", reason: string) =>
        new ConnectorError(code, reason);
      if (!this.#ports.isOwner(context)) throw refuse("policy_denied", "only an owner restarts");
      if (this.#stopped === null || stopRef !== this.#stopRef)
        throw refuse("conflict", "this is not the present stop");
      if (this.#open.size > 0)
        throw refuse("conflict", "a rehearsal has no known result. Reconcile it first");
      if (this.#unchecked.size > 0)
        throw refuse("conflict", "a rehearsal was not checked. Reconcile it first");
      const approval = await this.#approval();
      if (!approval) throw refuse("policy_denied", "the list has no valid approval");
      if (this.#drifted()) throw refuse("conflict", "tools, policy or adapters have changed");
      const allowlist = this.#digest;
      const fact = { kind: "restored", allowlist, approvedBy: approval.by } as const;
      if (!(await this.#store(fact, context)))
        throw new ConnectorError("audit_unavailable", "the start could not be stored");
      // An emergency stop during the lines above must win.
      if (stopRef !== this.#stopRef) throw refuse("conflict", "it was stopped again");
      this.#halt = new AbortController();
      this.#stopped = null;
    });
  }

  /** Looks once at all rules. */
  look(): Promise<Look> {
    return this.#one(async () => {
      const halt = this.#halt.signal;
      const nothing = { proposals: [], unknown: 0 };
      const end = async (reason: StopReason) => {
        await this.#stop(reason);
        return { ...nothing, stopped: this.#stopped };
      };
      if (this.#isStopped()) return { ...nothing, stopped: this.#stopped };
      if (this.#drifted()) return end("drift");
      if (!(await this.#approval())) return end("stale_approval");
      const rules = this.#allowlist.rules.filter((r) => !this.#revoked.has(r.id));
      let readings: Signal[];
      try {
        readings = (await this.#ports.signals(rules, halt)).map((one) => checkSignal(one));
      } catch {
        return end("source_failed");
      }
      if (this.#isStopped()) return { ...nothing, stopped: this.#stopped };
      if (readings.some((r) => r.alert === "severe")) return end("severe_alert");

      const now = this.#ports.clock.now();
      const proposals: Proposal[] = [];
      let [decided, unknown] = [0, 0];
      for (const rule of rules) {
        if (this.#revoked.has(rule.id)) continue;
        if (!(now < Date.parse(rule.expiresAt))) return end("stale_approval");
        const found = readings.filter(
          (r) => r.metric === rule.metric && refKey(r.target) === refKey(rule.target),
        );
        const [reading] = found;
        // Two readings that differ decide as little as none.
        if (!reading || found.length > 1 || reading.value === null) {
          unknown++;
          continue;
        }
        if (!this.#isFresh(rule, reading.observedAt, now)) return end("stale_metric");
        decided++;
        const { value, observedAt } = reading;
        const crossed =
          rule.direction === "above" ? value > rule.threshold : value < rule.threshold;
        if (!crossed) continue;
        const earlier = [...this.#proposals.values()].filter((p) => p.proposal.ruleId === rule.id);
        if (earlier.some((p) => now - p.at < rule.cooldownMs)) continue;
        if (earlier.filter((p) => now - p.at < rule.windowMs).length >= rule.budget)
          return end("budget_spent");
        if (!(await this.#allowed(rule))) return end("denied");
        if (this.#isStopped()) return { ...nothing, stopped: this.#stopped };
        const { id: ruleId, operationId, target, metric } = rule;
        const facts = { ruleId, operationId, target, metric, value, observedAt };
        const digest = structuredDigest("cloudflare/autonomy-proposal/v1", { ...facts, now });
        const proposal = { id: `prp_${digest.slice(7, 31)}`, ...facts };
        if (!(await this.#store({ kind: "proposed", proposal })))
          return { ...nothing, stopped: this.#stopped };
        proposals.push(proposal);
      }
      await this.#store({ kind: "looked", decided, unknown });
      return { proposals, unknown, stopped: this.#stopped };
    });
  }

  /** Looks at a fixed pace until it is stopped. Never two looks at a time. */
  async watch(everyMs: number, signal: AbortSignal): Promise<StopReason | "ended"> {
    if (!(Number.isSafeInteger(everyMs) && everyMs >= 1000))
      throw new ConnectorError("invalid_request", "the pace is too fast");
    while (!signal.aborted) {
      const { stopped } = await this.look();
      if (stopped !== null) return stopped;
      const both = AbortSignal.any([signal, this.#halt.signal]);
      await new Promise<void>((resolve) => {
        const cancel = this.#ports.clock.after(everyMs, resolve);
        const wake = () => {
          cancel();
          resolve();
        };
        if (both.aborted) wake();
        else both.addEventListener("abort", wake, { once: true });
      });
    }
    return this.#stopped ?? "ended";
  }

  /** Plays one fresh proposal through against fixtures, with every condition of a real action. */
  rehearse(proposalId: string): Promise<"applied" | StopReason> {
    return this.#one(async () => {
      if (this.#stopped !== null) return this.#stopped;
      const entry = this.#proposals.get(proposalId);
      const rule = this.#allowlist.rules.find((r) => r.id === entry?.proposal.ruleId);
      if (!entry || !rule) throw new ConnectorError("not_found", "no such proposal");
      if (entry.used) throw new ConnectorError("conflict", "the proposal was used already");
      if (this.#revoked.has(rule.id))
        throw new ConnectorError("policy_denied", "the rule was revoked");
      const { proposal } = entry;
      const lease = await this.#ports.lease(proposal.target).catch(() => null);
      if (!lease) return this.#end("conflicting_lease");
      this.#leases.set(proposalId, lease.release);
      const reason = await this.#lastDoubt(rule, proposal);
      if (reason !== null || this.#revoked.has(rule.id) || this.#isStopped()) {
        await this.#release(proposalId);
        return this.#end(reason ?? "denied");
      }
      if (!(await this.#store({ kind: "rehearsal_started", proposalId }))) {
        await this.#release(proposalId);
        return "log_unavailable";
      }
      const dispatchDoubt =
        this.#isStopped() || this.#revoked.has(rule.id)
          ? "denied"
          : await this.#lastDoubt(rule, proposal);
      if (dispatchDoubt !== null || this.#isStopped() || this.#revoked.has(rule.id)) {
        // A decision may change while the start receipt is stored. Nothing was dispatched.
        if (!(await this.#settle(proposalId, "not_applied"))) return "log_unavailable";
        return this.#status() ?? this.#end(dispatchDoubt ?? "denied");
      }
      const { rehearsal } = this.#ports;
      const halt = this.#halt.signal;
      const ran = await rehearsal.run(proposal, halt).catch(() => "unknown" as const);
      const result = ran === "done" ? "applied" : ran === "failed" ? "not_applied" : null;
      // The lease stays until somebody knows what happened.
      if (result === null) return this.#end("action_uncertain");
      const settled = await this.#settle(proposalId, result);
      if (!settled) return "log_unavailable";
      if (result === "not_applied") return this.#end("action_failed");
      return this.#check(rule, proposal);
    });
  }

  /**
   * Reads what rehearsals without a known result did, and checks those that took effect. Repeats
   * none, and leaves one alone whose call has not come back. True once all are known and checked. A check that fails is a new stop, so nobody can
   * restart on the strength of the one they looked at before.
   */
  reconcile(context: Context): Promise<boolean> {
    return this.#one(async () => {
      this.#own(context);
      for (const [id, proposal] of [...this.#open]) {
        // It can still take effect, so nothing that is read now is final.
        if (this.#running.has(id)) continue;
        const seen = await this.#ports.rehearsal.look(proposal).catch(() => "unknown" as const);
        if (seen === "applied" || seen === "not_applied") await this.#settle(id, seen);
      }
      for (const [id, proposal] of [...this.#unchecked]) {
        const rule = this.#allowlist.rules.find((r) => r.id === proposal.ruleId);
        const passed = rule !== undefined && (await this.#passes(rule, proposal));
        if (!(await this.#store({ kind: "postcheck", proposalId: id, passed }))) break;
        if (!passed) await this.#stop("postcheck_failed", context, true);
      }
      return this.#open.size === 0 && this.#unchecked.size === 0;
    });
  }

  async #check(rule: Rule, proposal: Proposal): Promise<"applied" | StopReason> {
    const passed = await this.#passes(rule, proposal);
    if (!(await this.#store({ kind: "postcheck", proposalId: proposal.id, passed })))
      return this.#stopped ?? "log_unavailable";
    if (!passed) return this.#end("postcheck_failed");
    return this.#stopped ?? "applied";
  }

  /** No answer is not a pass. */
  async #passes(rule: Rule, proposal: Proposal): Promise<boolean> {
    const { rehearsal } = this.#ports;
    return (await rehearsal.check(rule.postcheck, proposal).catch(() => null)) === true;
  }

  /** Everything that may have changed since the proposal was made. */
  async #lastDoubt(rule: Rule, proposal: Proposal): Promise<StopReason | null> {
    const approval = await this.#approval();
    const allowed = await this.#allowed(rule);
    const now = this.#ports.clock.now();
    if (!approval || !holds(approval, this.#digest, now) || !(now < Date.parse(rule.expiresAt)))
      return "stale_approval";
    if (!allowed) return "denied";
    if (this.#drifted()) return "drift";
    if (!this.#isFresh(rule, proposal.observedAt, now)) return "stale_metric";
    return null;
  }

  #isFresh({ maxAgeMs }: Rule, observedAt: string, now: number): boolean {
    const age = now - Date.parse(observedAt);
    return age >= 0 && age <= maxAgeMs;
  }

  async #allowed(rule: Rule): Promise<boolean> {
    const { allows, context } = this.#ports;
    const answer: unknown = await allows(context, rule).catch(() => false);
    return answer === true;
  }

  /** Valid only from an owner who neither wrote the list nor is the controller. */
  async #approval(): Promise<PersonDecision | null> {
    const { approvalOf, clock, context } = this.#ports;
    const found = await approvalOf(this.#digest).catch(() => null);
    if (!found || found.by === this.#allowlist.author || found.by === context.principalId)
      return null;
    return holds(found, this.#digest, clock.now()) ? found : null;
  }

  #drifted(): boolean {
    try {
      const now = this.#ports.revisions();
      const then = this.#allowlist.revisions;
      return (["toolsDigest", "policyDigest", "adapterDigest"] as const).some(
        (key) => now[key] !== then[key],
      );
    } catch {
      return true;
    }
  }

  async #settle(proposalId: string, result: "applied" | "not_applied"): Promise<boolean> {
    if (!(await this.#store({ kind: "rehearsal_ended", proposalId, result }))) return false;
    await this.#release(proposalId);
    return true;
  }

  async #release(proposalId: string): Promise<void> {
    const release = this.#leases.get(proposalId);
    this.#leases.delete(proposalId);
    await release?.().catch(() => undefined);
  }

  async #end(reason: StopReason): Promise<StopReason> {
    await this.#stop(reason);
    return this.#stopped ?? reason;
  }

  /** The first reason stays, except that an emergency stop or a later finding replaces it. */
  async #stop(
    reason: StopReason,
    context = this.#ports.context,
    replaces = reason === "emergency",
  ): Promise<boolean> {
    if (this.#stopped === null || replaces) {
      this.#stopped = reason;
      this.#stopRef = this.#refFor(reason);
    }
    this.#halt.abort();
    return this.#store({ kind: "stopped", reason }, context);
  }

  #stops = 0;
  #refFor(reason: StopReason): string {
    const facts = { reason, last: this.#last, count: ++this.#stops };
    return `stop_${structuredDigest("cloudflare/autonomy-stop/v1", facts).slice(7, 31)}`;
  }

  /** Read again after each wait, because a stop does not queue. */
  #status(): StopReason | null {
    return this.#stopped;
  }
  #isStopped(): boolean {
    return this.#stopped !== null;
  }

  #own(context: Context): void {
    requireContext(context);
    if (
      context.projectKey !== this.#ports.projectKey ||
      context.environment !== this.#ports.context.environment
    )
      throw new ConnectorError(
        "policy_denied",
        "the context belongs to another project or environment",
      );
  }

  #one<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** Stores and applies one fact. If the log fails, everything stops and the answer is false. */
  #store(happened: AutonomyFact, context = this.#ports.context): Promise<boolean> {
    const next = this.#writes.then(async () => {
      const event: AutonomyEvent = sealEvent<AutonomyEvent>(AUTONOMY_LOG, {
        sequence: this.#sequence,
        projectKey: this.#ports.projectKey,
        at: new Date(this.#ports.clock.now()).toISOString(),
        principalId: context.principalId,
        happened,
        previous: this.#last,
        evidenceClass: this.#ports.evidenceClass,
      });
      try {
        await this.#ports.log.append(structuredClone(event));
      } catch {
        if (this.#stopped === null) {
          this.#stopped = "log_unavailable";
          this.#stopRef = this.#refFor("log_unavailable");
        }
        this.#halt.abort();
        return false;
      }
      this.#apply(event);
      return true;
    });
    this.#writes = next;
    return next;
  }

  #apply({ happened: h, at, sequence, digest }: AutonomyEvent): void {
    this.#sequence = sequence + 1;
    this.#last = digest;
    if (h.kind === "proposed")
      this.#proposals.set(h.proposal.id, {
        ...{ proposal: h.proposal, at: Date.parse(at), used: false },
      });
    else if (h.kind === "rule_revoked") this.#revoked.add(h.ruleId);
    else if (h.kind === "rehearsal_started") {
      const entry = this.#proposals.get(h.proposalId);
      if (!entry) return;
      entry.used = true;
      this.#open.set(h.proposalId, entry.proposal);
    } else if (h.kind === "rehearsal_ended") {
      const proposal = this.#open.get(h.proposalId);
      this.#open.delete(h.proposalId);
      if (proposal && h.result === "applied") this.#unchecked.set(h.proposalId, proposal);
    } else if (h.kind === "postcheck") this.#unchecked.delete(h.proposalId);
  }
}
