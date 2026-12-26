import { canonicalize, type Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  effectiveRisk,
  isMutation,
  parseDescriptor,
  parseResourceRef,
  placeholdersIn,
  refKey,
  requireContext,
  RISKS,
  type ActivityEvent,
  type AliasDirectory,
  type AuthorizationDecision,
  type Authorizer,
  type Check,
  type Clock,
  type Context,
  type ErrorCode,
  type OperationClient,
  type OperationDescriptor,
  type ResourceRef,
  type Risk,
} from "../../core/contracts/index.ts";
import type { OperationManifest } from "../../core/operations/index.ts";
import type { PlanJournal, StoredPlan } from "./journal.ts";
import {
  covers,
  differences,
  isObject,
  planDigest,
  planRef,
  stateDigest,
  type ChangeIntent,
  type ChangeKind,
  type Json,
  type JsonObject,
  type Plan,
  type PlanDraft,
  type PlanStep,
  type State,
  type StepCall,
  type StepDraft,
} from "./model.ts";
import { contained, PlanReader } from "./reader.ts";
import { parseIntent } from "./schemas.ts";

const MAX_STEPS = 20;
/** The target, or the proof that a kind of change needs, is not what it was. */
const CHANGED: ReadonlySet<ErrorCode> = new Set(["stale_state", "conflict"]);
export const DEFAULT_PLAN_MS = 60 * 60 * 1000;

/** Making a plan is a local operation that policy must allow, like any other. */
export const PLAN_OPERATION: OperationDescriptor = parseDescriptor({
  ...{ id: "change.plan", version: 1, transport: "local", method: null, path: null },
  ...{ scope: "none", targetKind: null, risk: "PLAN", dataClass: "configuration" },
  pagination: { mode: "single", maxPageSize: null },
  ...{ permissionCandidates: [], entitlement: null, sourceRevision: null, disabledReason: null },
});

export interface PlannerPorts {
  readonly kinds: readonly ChangeKind[];
  readonly client: OperationClient;
  readonly directory: AliasDirectory;
  readonly authorizer: Authorizer;
  readonly manifest: OperationManifest;
  readonly journal: PlanJournal;
  readonly clock: Clock;
  /** How long a plan can be approved and started. */
  readonly planMs?: number;
}

const highest = (risks: readonly Risk[]): Risk =>
  risks.reduce((a, b) => (RISKS.indexOf(a) >= RISKS.indexOf(b) ? a : b));

const wrong = (step: string, what: string) =>
  new ConnectorError("internal_error", `step ${step}: ${what}`);

/** The state after a step, as far as the plan knows it. */
export function apply(state: State, change: State): State {
  if (change === null) return null;
  const merged: Record<string, Json> = { ...state };
  for (const [key, value] of Object.entries(change)) {
    const old = merged[key];
    merged[key] = isObject(value) && isObject(old) ? (apply(old, value) ?? {}) : value;
  }
  return merged;
}

/** 32 hexadecimal digits or a UUID: a provider ID that should have been an alias. */
const PROVIDER_ID =
  /(?<![0-9a-f])([0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/i;

const observedAt = (observer: string, target: ResourceRef) => `${observer} ${refKey(target)}`;

/** Turns intents into plans. It reads the provider and changes nothing. */
export class ChangePlanner {
  readonly #ports: PlannerPorts;
  readonly #kinds = new Map<string, { kind: ChangeKind; check: Check<JsonObject> }>();

  constructor(ports: PlannerPorts) {
    this.#ports = ports;
    for (const kind of ports.kinds) {
      if (this.#kinds.has(kind.kind)) throw new TypeError(`${kind.kind} is registered twice`);
      this.#kinds.set(kind.kind, { kind, check: compileSchema<JsonObject>(kind.spec) });
    }
  }

  kind(name: string): ChangeKind {
    const found = this.#kinds.get(name);
    if (found === undefined) throw new ConnectorError("invalid_request", "unknown change kind");
    return found.kind;
  }

  /** The operations with their permissions and the revision of the API they follow. */
  get manifestDigest(): Sha256 {
    return this.#ports.manifest.digest;
  }

  /**
   * What a receipt says about where an operation is defined. A change can be settled after its
   * operation has left the manifest, so that is no reason to refuse.
   */
  originOf(operationId: string): Pick<ActivityEvent, "operationVersion" | "manifestDigest"> {
    const { manifest } = this.#ports;
    const found = manifest.list().find(({ descriptor }) => descriptor.id === operationId);
    return found === undefined
      ? { operationVersion: 1, manifestDigest: null }
      : { operationVersion: found.descriptor.version, manifestDigest: manifest.digest };
  }

  /** Without a kind it only reads operations, and has no observers. */
  reader(context: Context, kind: Pick<ChangeKind, "observers"> = { observers: {} }): PlanReader {
    const { client, directory, manifest } = this.#ports;
    return new PlanReader(client, directory, context, kind, manifest);
  }

  /** The state of a target and its digest, which an intent names as its baseline. */
  async baseline(
    context: Context,
    changeKind: string,
    target: ResourceRef,
  ): Promise<{ readonly state: State; readonly baselineRef: Sha256 | null }> {
    const kind = this.kind(changeKind);
    await this.authorize(context, target);
    this.#requireTarget(context, kind, target);
    await this.#screen(context, kind, target, null);
    const state = await this.reader(context, kind).observe(kind.baseline, target);
    await this.authorize(context, target);
    return { state, baselineRef: stateDigest(state) };
  }

  async plan(context: Context, value: ChangeIntent): Promise<StoredPlan> {
    requireContext(context);
    const intent = parseIntent(value);
    const kind = this.kind(intent.changeKind);
    const spec = this.#kinds.get(intent.changeKind)?.check(intent.desiredSpec) ?? {};
    const target = parseResourceRef(intent.target);
    const decision = await this.authorize(context, target);
    this.#requireTarget(context, kind, target);
    await this.#screen(context, kind, target, spec);

    const reader = this.reader(context, kind);
    const before = await reader.observe(kind.baseline, target);
    if (stateDigest(before) !== intent.baselineRef) {
      throw new ConnectorError("stale_state", "the target changed since the baseline");
    }
    const draft = await contained("the plan could not be made", () =>
      kind.plan({ target, spec, before, reader }),
    );
    if (draft.steps.length === 0) {
      throw new ConnectorError("invalid_request", "the target already has this configuration");
    }
    const known = new Map([[observedAt(kind.baseline, target), before]]);
    const steps = await this.#steps(context, kind, draft.steps, reader, known);
    return this.#store(context, decision, reader, { intent, recovers: null, draft, steps });
  }

  /**
   * A plan that undoes what another one did, last step first. It needs its own approval. Steps
   * that were already undone are left out. Anything else than the state the plan left behind
   * stops it, because somebody else changed it since.
   */
  async planRecovery(context: Context, ref: string): Promise<StoredPlan> {
    requireContext(context);
    const stored = this.#ports.journal.load(context.projectKey, ref);
    if (stored === null) throw new ConnectorError("policy_denied", "no such plan");
    const { plan, status, events } = stored;
    if (status !== "succeeded" && status !== "recovery_required") {
      throw new ConnectorError("conflict", "only a finished or stopped plan can be undone");
    }
    if (plan.recovers !== null) {
      throw new ConnectorError("invalid_request", "undo the first plan, not its recovery");
    }
    if (plan.environment !== context.environment) {
      throw new ConnectorError("policy_denied", "the plan is for another environment");
    }
    const first = plan.steps[0];
    if (first === undefined) throw wrong("?", "a plan has steps");
    const decision = await this.authorize(context, first.target);
    const reader = this.reader(context, this.kind(first.changeKind));
    const known = new Map<string, State>();
    const drafts: StepDraft[] = [];
    const leftovers: string[] = [];
    const notes: string[] = [];
    for (const step of plan.steps.toReversed()) {
      const done = events.findLast((e) => e.kind === "verified" && e.step === step.id);
      const began = events.findLast((e) => e.kind === "intent" && e.step === step.id);
      if (done?.kind !== "verified" || began?.kind !== "intent") continue;
      if (step.recoverability === "inert") {
        leftovers.push(`step ${step.id} leaves something unused behind`);
        continue;
      }
      if (step.recovery === null) {
        throw new ConnectorError("conflict", `step ${step.id} cannot be undone`);
      }
      const at = observedAt(step.observer, step.target);
      const own = this.reader(context, this.kind(step.changeKind));
      const now = known.has(at) ? known.get(at) : await own.observe(step.observer, step.target);
      if (now === undefined) throw wrong(step.id, "no state");
      // Once a step is planned for, the ones before it on the same thing follow from it.
      if (!known.has(at)) {
        if (stateDigest(now) === began.before) continue;
        if (stateDigest(now) !== done.after) {
          throw new ConnectorError("stale_state", `step ${step.id}: changed since the plan`);
        }
      }
      known.set(at, now);
      const { risk = step.risk, notes: said, ...call } = step.recovery;
      notes.push(...(said ?? [`what else undoing step ${step.id} does was not described`]));
      drafts.push({
        ...call,
        ...{ id: `undo_${step.id}`, risk: highest([risk, step.risk]) },
        ...{ recoverability: "forward_only", recovery: null },
      });
      reader.observed ||= own.observed;
    }
    if (drafts.length === 0) throw new ConnectorError("conflict", "nothing is left to undo");
    const kinds = new Map(plan.steps.map((step) => [`undo_${step.id}`, step.changeKind]));
    const steps = await this.#steps(
      context,
      this.kind(first.changeKind),
      drafts,
      reader,
      known,
      kinds,
    );
    const draft = {
      steps: drafts,
      // The notes of the first plan are about the other direction.
      impact: { affects: plan.impact.affects, notes, quota: null, cost: null },
      recoveryLimits: [
        "a recovery is not undone again; make a new plan instead",
        ...[...plan.recoveryLimits, ...leftovers],
      ],
    };
    return this.#store(context, decision, reader, { intent: null, recovers: ref, draft, steps });
  }

  /** Checks before every step whose starting state the plan names. See `requireBefore`. */
  async requireUnchanged(context: Context, plan: Plan): Promise<void> {
    for (const step of plan.steps) {
      if ("digest" in step.before) {
        await this.requireBefore(context, plan, step, step.before.digest);
      }
    }
  }

  /**
   * Throws `stale_state` unless the state is the one a step starts from, and whatever the kind
   * throws if something that no observer sees does not hold any more.
   */
  async requireBefore(
    context: Context,
    { intent }: Plan,
    { id, changeKind, observer, target: seenAt }: PlanStep,
    digest: Sha256 | null,
  ): Promise<void> {
    const kind = this.kind(changeKind);
    const reader = this.reader(context, kind);
    const state = await reader.observe(observer, seenAt);
    if (stateDigest(state) !== digest) {
      throw new ConnectorError("stale_state", `step ${id}: the state changed since the plan`);
    }
    if (intent === null) return;
    const { target, desiredSpec: spec } = intent;
    await contained(`step ${id}: the last check failed`, () =>
      kind.recheck?.({ target, spec, state, reader }),
    );
  }

  /**
   * Whether a plan could be started now, for an approver to ask right before deciding: it is
   * known, nobody tried it, it has not expired, and its targets are unchanged. Throws if the
   * provider or policy gives no clear answer, which is not a yes.
   */
  async planIsCurrent(context: Context, digest: Sha256): Promise<boolean> {
    requireContext(context);
    const { journal, clock, manifest } = this.#ports;
    const stored = journal.load(context.projectKey, planRef(digest));
    const [first] = stored?.plan.steps ?? [];
    if (stored === null || first === undefined) return false;
    const { plan, status } = stored;
    const isOpen = () => clock.now() < Date.parse(plan.expiresAt);
    if (
      plan.digest !== digest ||
      plan.environment !== context.environment ||
      status !== "validated" ||
      plan.manifestDigest !== manifest.digest ||
      !isOpen()
    ) {
      return false;
    }
    const decision = await this.authorize(context, first.target);
    if (
      decision.policyRevision !== plan.policyRevision ||
      decision.grantRevision !== plan.grantRevision
    ) {
      return false;
    }
    try {
      await this.requireUnchanged(context, plan);
    } catch (error) {
      if (error instanceof ConnectorError && CHANGED.has(error.code)) return false;
      throw error;
    }
    await this.authorize(context, first.target);
    return isOpen();
  }

  #screen(context: Context, kind: ChangeKind, target: ResourceRef, spec: JsonObject | null) {
    const { directory } = this.#ports;
    const isGranted = (ref: ResourceRef) => directory.resolve(context, ref) !== null;
    return contained("the request could not be checked", () =>
      kind.screen?.({ target, spec, isGranted }),
    );
  }

  #requireTarget(context: Context, kind: ChangeKind, target: ResourceRef): void {
    if (target.environment !== context.environment) {
      throw new ConnectorError("policy_denied", "the target is in another environment");
    }
    if (target.kind !== kind.targetKind) {
      throw new ConnectorError("invalid_request", "the target has the wrong kind");
    }
  }

  /** Asks policy whether the caller may plan changes of this target. */
  async authorize(context: Context, target: ResourceRef): Promise<AuthorizationDecision> {
    let decision: AuthorizationDecision;
    try {
      decision = await this.#ports.authorizer.authorize({
        ...{ context, descriptor: PLAN_OPERATION, target, approval: null },
      });
    } catch {
      throw new ConnectorError("policy_denied", "policy did not answer");
    }
    if (((decision as AuthorizationDecision | undefined)?.allowed as unknown) !== true) {
      throw new ConnectorError("policy_denied", "policy refused");
    }
    return decision;
  }

  /** Checks each step and works out what must hold before it. */
  async #steps(
    context: Context,
    kind: ChangeKind,
    drafts: readonly StepDraft[],
    reader: PlanReader,
    known: ReadonlyMap<string, State>,
    kinds: ReadonlyMap<string, string> = new Map(),
  ): Promise<PlanStep[]> {
    if (drafts.length > MAX_STEPS) throw wrong("?", "a plan has too many steps");
    const states = new Map(known);
    const last = new Map<string, string>();
    const steps: PlanStep[] = [];
    for (const draft of drafts) {
      const { id, recoverability, recovery } = draft;
      if (!/^[a-z][a-z0-9_]{0,60}$/.test(id) || steps.some((step) => step.id === id)) {
        throw wrong(id, "needs a unique name");
      }
      const risk = this.#checkCall(context, id, draft);
      const at = observedAt(draft.observer, draft.target);
      if (!states.has(at)) states.set(at, await reader.observe(draft.observer, draft.target));
      const before = states.get(at) ?? null;
      const after = apply(before, draft.expected);
      if (covers(before, draft.expected)) throw wrong(id, "changes nothing");
      const needsRecovery = recoverability === "reversible" || recoverability === "compensable";
      if (needsRecovery !== (recovery !== null)) throw wrong(id, "recovery does not fit its class");
      if (recovery !== null) this.#checkRecovery(context, draft, recovery, before, after);

      const earlier = last.get(at);
      const changeKind = kinds.get(id) ?? kind.kind;
      steps.push({
        ...{ ...draft, changeKind },
        risk: highest([...(draft.risk === undefined ? [] : [draft.risk]), risk]),
        before: earlier === undefined ? { digest: stateDigest(before) } : { after: earlier },
        differences: differences(before, draft.expected),
      });
      states.set(at, after);
      last.set(at, id);
    }
    return steps;
  }

  /** The recovery must exist, be allowed and really lead back before the plan can be applied. */
  #checkRecovery(
    context: Context,
    { id, observer, target, recoverability }: StepDraft,
    recovery: StepCall,
    before: State,
    after: State,
  ): void {
    this.#checkCall(context, id, recovery);
    if (observedAt(recovery.observer, recovery.target) !== observedAt(observer, target)) {
      throw wrong(id, "its recovery is seen elsewhere");
    }
    if (recoverability !== "reversible") return;
    const restored = apply(after, recovery.expected);
    if (canonicalize(restored) !== canonicalize(before)) {
      throw wrong(id, "its recovery does not restore the state before it");
    }
  }

  /** Returns the risk of the call in this environment. */
  #checkCall(context: Context, id: string, call: StepCall): Risk {
    const { descriptor, body } = this.#ports.manifest.get(call.operationId);
    if (!isMutation(descriptor.risk)) throw wrong(id, "its operation changes nothing");
    if (descriptor.dataClass === "secret") {
      throw new ConnectorError("operation_disabled", "a plan cannot carry a secret");
    }
    const target = parseResourceRef(call.target);
    if (target.environment !== context.environment) {
      throw wrong(id, "its target is in another environment");
    }
    if (target.kind !== descriptor.targetKind) throw wrong(id, "its target has the wrong kind");
    this.#ports.manifest.checkQuery(call.operationId, call.params);
    const isElsewhere = [...placeholdersIn(call.params), ...placeholdersIn(call.body)].some(
      ({ of }) => of.environment !== context.environment,
    );
    if (isElsewhere) throw wrong(id, "it uses something of another environment");
    if (Object.keys(call.body).some((name) => !(body?.fields.includes(name) ?? false))) {
      throw wrong(id, "a body field is not allowed");
    }
    return effectiveRisk(descriptor.risk, context.environment);
  }

  async #store(
    context: Context,
    decision: AuthorizationDecision,
    reader: PlanReader,
    parts: Pick<Plan, "intent" | "recovers" | "steps"> & { readonly draft: PlanDraft },
  ): Promise<StoredPlan> {
    const { journal, manifest, clock, planMs = DEFAULT_PLAN_MS } = this.#ports;
    const { intent, recovers, steps, draft } = parts;
    const [first] = steps;
    if (first === undefined) throw wrong("?", "a plan has steps");
    const now = clock.now();
    const content: Omit<Plan, "digest"> = {
      ...{ schema: "CloudflarePlan", version: 1, projectKey: context.projectKey },
      ...{
        requestedBy: context.principalId,
        requestId: context.requestId,
        environment: context.environment,
      },
      ...{ intent, recovers, steps, risk: highest(steps.map((step) => step.risk)) },
      ...{ impact: draft.impact, recoveryLimits: draft.recoveryLimits },
      policyRevision: decision.policyRevision,
      grantRevision: decision.grantRevision,
      manifestDigest: manifest.digest,
      evidenceClass: reader.observed ? "observed" : "synthetic",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + planMs).toISOString(),
    };
    // Only what a change kind or a requester wrote. The other names come from this project.
    const written = {
      intent: intent === null ? null : { ...intent, findingRef: null },
      ...{ steps, impact: draft.impact, recoveryLimits: draft.recoveryLimits },
    };
    if (PROVIDER_ID.test(canonicalize(written))) {
      throw new ConnectorError("internal_error", "a plan contains a provider ID");
    }
    // The grant or the policy may have changed while the provider was read.
    const again = await this.authorize(context, intent?.target ?? first.target);
    if (
      again.policyRevision !== decision.policyRevision ||
      again.grantRevision !== decision.grantRevision
    ) {
      throw new ConnectorError("policy_denied", "the grant or policy changed while planning");
    }
    const ref = journal.save({ ...content, digest: planDigest(content) }, now);
    const stored = journal.load(context.projectKey, ref);
    if (stored === null) throw new ConnectorError("internal_error", "the plan was not stored");
    return stored;
  }
}
