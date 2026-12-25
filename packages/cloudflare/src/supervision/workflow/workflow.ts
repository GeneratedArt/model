import type { Sha256 } from "@generatedart/contracts";
import {
  type ApprovalBinding,
  type ApprovalGate,
  type Clock,
  ConnectorError,
  type Context,
  type Environment,
  type ErrorCode,
  parseResourceRef,
  refKey,
  requestDigest,
  requireContext,
  type Risk,
  RISKS,
} from "../../core/contracts/index.ts";
import type { AttemptReceipt, StoredPlan } from "../../change/planner/index.ts";
import { draftDigestOf, draftIssue, type IssueDraft } from "./draft.ts";
import {
  checkChain,
  type End,
  type EventLog,
  type Happened,
  sealEvent,
  type StepResult,
  WORKFLOW_LOG,
  type WorkflowEvent,
} from "./log.ts";
import { bindingOf, type PlannedChanges } from "./plans.ts";
import {
  changeDigestOf,
  type Check,
  checkDiagnosis,
  checkIncident,
  checkPlan,
  checkReview,
  type Diagnosis,
  type Evidence,
  type IncidentInput,
  MAX_EVIDENCE,
  type Patch,
  planDigestOf,
  type PlanInput,
  type Review,
  type Step,
} from "./records.ts";

export const ROLES = ["observer", "planner", "executor", "reviewer"] as const;
export type Role = (typeof ROLES)[number];

/** Each action has one role. Nobody has two roles, so nobody can carry a change alone. */
export const ACTIONS = {
  "incident.open": "observer",
  "incident.diagnose": "observer",
  "plan.write": "planner",
  "branch.write": "executor",
  "change.review": "reviewer",
  "change.execute": "executor",
  "recovery.write": "executor",
  "issue.publish": "planner",
} as const satisfies Record<string, Role>;
export type Action = keyof typeof ACTIONS;

/** Product repositories. No permission changes this. */
const READ_ONLY = ["generatedart/website", "generatedart/platform"];
const ENVIRONMENTS: readonly Environment[] = ["development", "preview"];

/** Isolated branches, from the orchestrator (#16). */
export interface BranchPort {
  /** Takes a branch for these files, or returns null if somebody else works on one of them. */
  take(
    context: Context,
    scope: Pick<PlanInput, "repository" | "files">,
  ): Promise<{ readonly leaseRef: string } | null>;
  /** Gives a lease back, and the work in it up. One that is over already is no error. */
  release(context: Context, leaseRef: string): Promise<void>;
  /** What the branch holds now. Null if the lease is over. */
  read(context: Context, leaseRef: string): Promise<Patch | null>;
}

/**
 * Posting on GitHub. It has its own permission and approval, and an approval of a cloud change
 * is worth nothing here. There is no implementation that reaches GitHub.
 */
export interface IssuePort {
  /** Whether a person approved exactly this text. Anything but `true` is a no. */
  approved(context: Context, draftDigest: Sha256): Promise<boolean>;
  open(context: Context, draft: IssueDraft): Promise<number>;
}

/** Carries out steps against fixtures. There is no other kind. */
export interface SimulatedExecutor {
  readonly synthetic: true;
  run(step: Step, attemptRef: string, signal: AbortSignal): Promise<StepResult>;
  /** Whether a step whose result was lost took effect. */
  look(step: Step, attemptRef: string): Promise<"applied" | "not_applied" | "unknown">;
  check(names: readonly string[], after: "steps" | "recovery"): Promise<readonly Check[]>;
}

export interface WorkflowPorts {
  readonly projectKey: string;
  readonly clock: Pick<Clock, "now">;
  readonly log: EventLog;
  /** Null for a principal without a role. */
  readonly roleOf: (context: Context) => Role | null;
  /** Policy, asked for each action. Anything but `true` is a denial, and so is a throw. */
  readonly allows: (
    context: Context,
    action: Action,
    incidentId: string | null,
  ) => Promise<boolean>;
  /** Repositories that may get a branch. */
  readonly repositories: ReadonlySet<string>;
  readonly branches: BranchPort;
  readonly approvals: ApprovalGate;
  readonly executor: SimulatedExecutor;
  /** The change planner. Null if only bare steps are simulated. */
  readonly changes: PlannedChanges | null;
  /** Null, the usual case, means that drafts stay drafts. */
  readonly issues: IssuePort | null;
  /** The risk of an operation in the manifest. Null if it is not there or not on. */
  readonly riskOf: (operationId: string) => Risk | null;
  readonly policyRevision: () => string;
  readonly grantRevision: () => string;
}

export type State =
  | "open"
  | "diagnosed"
  | "planned"
  | "branch_ready"
  | "in_review"
  | "reviewed"
  | "executing"
  /** Only with a cloud plan, whose way back needs an approval of its own. */
  | "recovery_needed"
  | "recovery_planned"
  | "in_doubt"
  | End;

interface Item {
  readonly id: string;
  incident: IncidentInput;
  readonly follows: string | null;
  state: State;
  reason: string | null;
  sightings: number;
  existingIssue: number | null;
  /** An issue was requested. Unless there is a number too, nobody knows if it exists. */
  issueRequested: boolean;
  /** Everybody who shaped the change. None of them may review it. */
  readonly makers: Set<string>;
  diagnosis: Diagnosis | null;
  plan: PlanInput | null;
  planDigest: Sha256 | null;
  plannedBy: string | null;
  leaseRef: string | null;
  /** The lease of a plan that was replaced. It goes back before another is taken. */
  oldLeaseRef: string | null;
  patch: Patch | null;
  changeDigest: Sha256 | null;
  reviewedBy: string | null;
  attemptRef: string | null;
  /** The cloud plan that undoes the first one. */
  recoveryRef: string | null;
  approval: { readonly approvalRef: string; readonly expiresAt: string } | null;
  /** Steps that were started, with their results. */
  readonly ran: { part: "steps" | "recovery"; index: number; result: StepResult | null }[];
}

export type ItemView = Readonly<{
  /** The only executor is a simulated one, so no state here says anything about a provider. */
  evidenceClass: "synthetic";
}> &
  Readonly<
    Pick<
      Item,
      | "id"
      | "state"
      | "reason"
      | "sightings"
      | "existingIssue"
      | "follows"
      | "planDigest"
      | "changeDigest"
      | "attemptRef"
      | "recoveryRef"
    >
  >;

const BEFORE_EXECUTION: readonly State[] = [
  "diagnosed",
  "planned",
  "branch_ready",
  "in_review",
  "reviewed",
];
const ENDED: readonly State[] = ["resolved", "recovered", "needs_person"];
const refuse = (code: ErrorCode, reason: string) => new ConnectorError(code, reason);
const short = (digest: Sha256) => digest.slice(7, 31);
export const planRefOf = (digest: Sha256) => `plan_${short(digest)}`;
export const evidenceRefOf = (digest: Sha256) => `ev_${short(digest)}`;
export const proposalRefOf = (digest: Sha256) => `prop_${short(digest)}`;

/**
 * Takes one incident from the first receipt to a simulated repair, with a different principal
 * for each part. Every step is stored before it counts, so the state can be rebuilt from the
 * log. It has no way to push, merge or change a provider.
 */
export class Workflow {
  readonly #ports: WorkflowPorts;
  readonly #items = new Map<string, Item>();
  readonly #stops = new Map<string, AbortController>();
  /** The dates of every receipt in the log, also of those that no incident holds any more. */
  readonly #receipts = new Map<Sha256, Pick<Evidence, "observedAt" | "expiresAt">>();
  /** The incident of every cloud plan that was ever named. An approval cannot move to another. */
  readonly #cloudPlans = new Map<string, string>();
  #sequence = 0;
  #last: Sha256 | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(ports: WorkflowPorts, events: readonly WorkflowEvent[] = []) {
    this.#ports = ports;
    checkChain(WORKFLOW_LOG, events, ports.projectKey);
    for (const event of events) this.#apply(event);
  }

  list(context: Context): ItemView[] {
    this.#own(context);
    return [...this.#items.values()].map((item) => this.#view(item));
  }

  /** Records an incident, or another sighting of one that is still being worked on. */
  open(context: Context, input: IncidentInput): Promise<ItemView> {
    return this.#one(async () => {
      await this.#may(context, "incident.open", null);
      const incident = checkIncident(input);
      const { resource, fingerprint } = incident;
      parseResourceRef(resource);
      if (resource.environment !== context.environment)
        throw refuse("policy_denied", "the resource is in another environment");
      if (!ENVIRONMENTS.includes(resource.environment))
        throw refuse("policy_denied", "only development and preview are handled");
      this.#fresh(incident.evidence);
      const same = [...this.#items.values()].filter((i) => i.incident.fingerprint === fingerprint);
      const running = same.find(({ state }) => !ENDED.includes(state));
      if (running) {
        if (refKey(running.incident.resource) !== refKey(resource))
          throw refuse("conflict", "the same fingerprint is about another resource");
        const { existingIssue } = incident;
        const evidence = this.#join(running.incident.evidence, incident.evidence);
        return this.#record(context, running.id, { kind: "seen_again", existingIssue, evidence });
      }
      const before = same.at(-1);
      const kept = { ...incident, existingIssue: before?.existingIssue ?? incident.existingIssue };
      const id = `inc_${short(fingerprint)}_${same.length + 1}`;
      return this.#record(context, id, {
        ...{ kind: "opened", incident: kept, follows: before?.id ?? null },
      });
    });
  }

  /** Stores a diagnosis. A new one, for example after new evidence, drops the plan and the rest. */
  diagnose(context: Context, id: string, input: Diagnosis): Promise<ItemView> {
    return this.#one(async () => {
      const item = this.#at(id, "open", ...BEFORE_EXECUTION);
      await this.#may(context, "incident.diagnose", id);
      const diagnosis = checkDiagnosis(input);
      this.#fresh(item.incident.evidence);
      const ids = diagnosis.hypotheses.map((h) => h.id);
      const known = new Set(item.incident.evidence.map((e) => e.digest));
      const cited = diagnosis.hypotheses.flatMap((h) => [...h.supports, ...h.contradicts]);
      if (new Set(ids).size !== ids.length) throw refuse("invalid_request", "a hypothesis repeats");
      if (!cited.every((one) => known.has(one)))
        throw refuse("invalid_request", "a hypothesis cites evidence the incident does not have");
      const leading = diagnosis.hypotheses.find((h) => h.id === diagnosis.leading);
      if (diagnosis.leading !== null && (!leading || leading.supports.length === 0))
        throw refuse("invalid_request", "the leading hypothesis has no evidence");
      const view = await this.#record(context, id, { kind: "diagnosed", diagnosis });
      return leading ? view : this.#end(context, id, "needs_person", "cause_not_decided");
    });
  }

  /** Stores a plan. A new one replaces an earlier one, and its patch and review with it. */
  plan(context: Context, id: string, input: PlanInput): Promise<ItemView> {
    return this.#one(async () => {
      const item = this.#at(id, ...BEFORE_EXECUTION);
      await this.#may(context, "plan.write", id);
      const given = checkPlan(input);
      this.#current(item);
      const { plan, cloudPlanBy } =
        given.cloudPlan === null
          ? { plan: given, cloudPlanBy: null }
          : this.#fromPlanner(context, id, given);
      const repository = plan.repository.toLowerCase();
      if (READ_ONLY.includes(repository) || !this.#ports.repositories.has(plan.repository))
        throw refuse("policy_denied", "the repository is not open to changes");
      if (plan.files.some((file) => /(^|\/)\.{0,2}(\/|$)/.test(file)))
        throw refuse("invalid_request", "a file path is not plain");
      if (plan.steps.length === 0) throw refuse("invalid_request", "there is no step");
      if (plan.cloudPlan === null && plan.recovery.length !== plan.steps.length)
        throw refuse("invalid_request", "each step needs a way back");
      const allowed = refKey(item.incident.resource);
      for (const { target } of [...plan.steps, ...plan.recovery]) {
        parseResourceRef(target);
        // A plan stays with the resource that has the trouble. Anything else is a new incident.
        if (refKey(target) !== allowed)
          throw refuse("policy_denied", "a step is about another resource");
      }
      this.#risksOf(plan);
      const planDigest = planDigestOf(id, item.incident.resource.environment, plan);
      return this.#record(context, id, { kind: "planned", plan, planDigest, cloudPlanBy });
    });
  }

  evidence(context: Context, id: string): Sha256[] {
    this.#own(context);
    return this.#item(id).incident.evidence.map(({ digest }) => digest);
  }

  /** The text of an issue for a person to read. */
  draft(context: Context, id: string): IssueDraft {
    this.#own(context);
    const item = this.#item(id);
    const { incident, sightings, diagnosis, plan, existingIssue } = item;
    return draftIssue(id, incident, sightings, diagnosis, plan, existingIssue);
  }

  /** Posts the draft that a person approved, at most once. Without an issue port it refuses. */
  publishDraft(context: Context, id: string): Promise<ItemView> {
    return this.#one(async () => {
      await this.#may(context, "issue.publish", id);
      const { issues } = this.#ports;
      if (issues === null) throw refuse("operation_disabled", "drafts are not posted from here");
      const item = this.#item(id);
      if (item.existingIssue !== null) throw refuse("conflict", "there is an issue already");
      if (item.issueRequested)
        throw refuse("mutation_uncertain", "an earlier request may have opened an issue");
      const draft = this.draft(context, id);
      const draftDigest = draftDigestOf(draft);
      const approved: unknown = await issues.approved(context, draftDigest).catch(() => false);
      if (approved !== true) throw refuse("approval_invalid", "nobody approved this text");
      await this.#record(context, id, { kind: "issue_requested", draftDigest });
      const issue = await issues.open(context, draft).catch(() => null);
      if (!Number.isSafeInteger(issue) || issue === null || issue < 1)
        throw refuse("mutation_uncertain", "GitHub gave no usable answer");
      return this.#record(context, id, { kind: "issue_opened", issue });
    });
  }

  takeBranch(context: Context, id: string): Promise<ItemView> {
    return this.#one(async () => {
      const { plan, oldLeaseRef } = this.#at(id, "planned");
      await this.#may(context, "branch.write", id);
      if (!plan) throw refuse("conflict", "there is no plan");
      if (oldLeaseRef !== null) await this.#ports.branches.release(context, oldLeaseRef);
      const lease = await this.#ports.branches.take(context, plan);
      if (!lease) throw refuse("conflict", "somebody else works on these files");
      return this.#record(context, id, { kind: "branch_taken", leaseRef: lease.leaseRef });
    });
  }

  /** Hands the plan and the present state of the branch to review. Twice is the same as once. */
  submit(context: Context, id: string): Promise<ItemView> {
    return this.#one(async () => {
      const item = this.#at(id, "branch_ready", "in_review");
      await this.#may(context, "branch.write", id);
      const patch = await this.#readPatch(context, item);
      const changeDigest = this.#digest(item, patch);
      if (item.state === "in_review" && item.changeDigest === changeDigest) return this.#view(item);
      return this.#record(context, id, { kind: "submitted", patch, changeDigest });
    });
  }

  review(context: Context, id: string, input: Review): Promise<ItemView> {
    return this.#one(async () => {
      const item = this.#at(id, "in_review");
      await this.#may(context, "change.review", id);
      const review = checkReview(input);
      if (item.makers.has(context.principalId))
        throw refuse("policy_denied", "a reviewer had a part in the change");
      if (review.changeDigest !== item.changeDigest)
        throw refuse("plan_mismatch", "the review is about another change");
      if (review.verdict === "approve") {
        await this.#unchanged(context, item);
        this.#current(item);
        const status = new Map(review.checks.map((c) => [c.name, c.status]));
        const required = item.plan?.requiredChecks ?? [];
        // A check that was skipped, is unknown or is not listed has not passed.
        if (
          status.size !== review.checks.length ||
          !required.every((name) => status.get(name) === "passed") ||
          review.checks.some((c) => c.status !== "passed")
        )
          throw refuse("conflict", "not all checks have passed");
      }
      return this.#record(context, id, { kind: "reviewed", review });
    });
  }

  /**
   * What an owner or operator has to approve, before this time, for the change to run. A cloud
   * plan is approved as the planner made it, with its own end, and so is the plan of its recovery.
   */
  approvalFor(context: Context, id: string, expiresAt: string): ApprovalBinding {
    this.#own(context);
    const item = this.#at(id, "reviewed", "recovery_planned");
    const planRef = this.#nextPlan(item);
    if (planRef === null) return this.#binding(item, expiresAt);
    return bindingOf(this.#untried(context, planRef));
  }

  /**
   * Plans the way back for a cloud plan that is partly in place or failed its checks. A person
   * approves it like the first one, and `execute` runs it. If the planner sees that something
   * else has changed since, or that nothing is left, a person goes on.
   */
  planRecovery(context: Context, id: string): Promise<ItemView> {
    return this.#one(async () => {
      const item = this.#at(id, "recovery_needed", "recovery_planned", "in_doubt");
      const { plan, state, reason, recoveryRef: earlier } = item;
      await this.#may(context, "recovery.write", id);
      if (plan?.cloudPlan == null) throw refuse("conflict", "there is no cloud plan");
      if (state === "in_doubt" && (earlier !== null || reason === "step_result_unknown"))
        throw refuse("conflict", "first find out what happened, with `settle`");
      let recoveryRef: string;
      try {
        recoveryRef = (await this.#changes().planRecovery(context, plan.cloudPlan)).ref;
      } catch (error) {
        const code = error instanceof ConnectorError ? error.code : null;
        if (code !== "conflict" && code !== "stale_state") throw error;
        return this.#end(context, id, "needs_person", "recovery_not_possible");
      }
      this.#untried(context, recoveryRef);
      return this.#record(context, id, { kind: "recovery_planned", recoveryRef });
    });
  }

  /** Uses the approval up and simulates the change, its checks and, if needed, its recovery. */
  async execute(
    context: Context,
    id: string,
    approval: { readonly approvalRef: string; readonly expiresAt: string },
    signal?: AbortSignal,
  ): Promise<ItemView> {
    const stop = new AbortController();
    const cancel = () => {
      stop.abort();
    };
    const { item, planRef } = await this.#one(async () => {
      const item = this.#at(id, "reviewed", "recovery_planned");
      await this.#may(context, "change.execute", id);
      if ((this.#ports.executor.synthetic as unknown) !== true)
        throw refuse("operation_disabled", "only a simulated executor is allowed");
      if (context.principalId === item.reviewedBy)
        throw refuse("policy_denied", "a reviewer cannot carry the change out");
      // The way back does not wait for fresh evidence or for the branch.
      if (item.state === "reviewed") {
        this.#current(item);
        if (item.plan) this.#risksOf(item.plan);
        await this.#unchanged(context, item);
      }
      const planRef = this.#nextPlan(item);
      const binding =
        planRef === null
          ? this.#binding(item, approval.expiresAt)
          : bindingOf(this.#untried(context, planRef));
      // An approval is for the one who asked, and cannot be passed on.
      if (planRef !== null && binding.requestedBy !== context.principalId)
        throw refuse("policy_denied", "somebody else asked for the cloud plan");
      const { approvalRef } = approval;
      if (!(this.#ports.clock.now() < Date.parse(binding.expiresAt)))
        throw refuse("approval_invalid", "the approval has expired");
      if (signal?.aborted) throw refuse("cancelled", "stopped before it began");
      // The planner uses the approval of a cloud plan up itself, after its own checks.
      if (planRef === null) {
        const decision = await this.#ports.approvals
          .consume(context, { approvalRef, binding })
          .catch(() => null);
        if ((decision?.allowed as unknown) !== true)
          throw refuse("approval_invalid", "the approval does not cover this change");
      }
      const attemptRef = `att_${short(binding.planDigest)}`;
      this.#stops.set(id, stop);
      try {
        const { expiresAt } = binding;
        const started = { attemptRef, approvalRef, expiresAt };
        await this.#record(context, id, { kind: "execution_started", ...started });
      } catch (error) {
        this.#stops.delete(id);
        throw error;
      }
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      return { item, planRef };
    });
    try {
      if (planRef !== null)
        return await this.#runPlan(context, item, planRef, approval.approvalRef, stop.signal);
      return await this.#carryOut(context, item, stop.signal);
    } finally {
      this.#stops.delete(id);
      signal?.removeEventListener("abort", cancel);
    }
  }

  /**
   * Stops a running simulation before its next step. Needs no role, only the project. A step that
   * is on its way out is not broken off. A run that was stopped never ends as a success.
   */
  stop(context: Context, id: string): boolean {
    this.#own(context);
    const running = this.#stops.get(id);
    running?.abort();
    return running !== undefined;
  }

  /**
   * After a restart in the middle of a simulation. Reads what each started step did and never
   * runs one again. Unless all of them took effect, a person has to go on. If the check after
   * them fails, the recovery runs, as long as nobody stops it and the approval still holds.
   *
   * With a cloud plan it can also be asked again while the outcome is in doubt. It only reads.
   */
  async settle(context: Context, id: string): Promise<ItemView> {
    const stop = new AbortController();
    const item = await this.#one(async () => {
      const found = this.#at(id, "executing", "in_doubt");
      await this.#may(context, "change.execute", id);
      if (this.#stops.has(id)) throw refuse("conflict", "the simulation is still running");
      this.#stops.set(id, stop);
      return found;
    });
    try {
      return await this.#readBack(context, item, stop.signal);
    } finally {
      this.#stops.delete(id);
    }
  }

  async #readBack(context: Context, item: Item, signal: AbortSignal): Promise<ItemView> {
    const { id, plan, attemptRef, ran } = item;
    const planRef = this.#nextPlan(item);
    if (planRef !== null) {
      if (this.#changes().load(context, planRef)?.status === "validated") {
        // Nothing was sent. The process that wanted to may still be alive, so this ends the plan.
        await this.#changes().close(context, planRef);
        return this.#one(() => this.#record(context, id, { kind: "plan_closed" }));
      }
      const receipt = await this.#changes().reconcile(context, planRef);
      // Closed like that by a process that could not say so here any more.
      if (receipt.status === "failed" && receipt.approvalRef === null)
        return this.#one(() => this.#record(context, id, { kind: "plan_closed" }));
      return this.#afterPlan(context, item, receipt, signal);
    }
    for (const { part, index, result: known } of [...ran]) {
      if (known === "done" || known === "failed") continue;
      const step = plan?.[part][index];
      const seen = step ? await this.#look(step, attemptRef) : "unknown";
      if (seen === "unknown") return this.#stopFor(context, id, "step_result_unknown");
      const result = seen === "applied" ? "done" : "failed";
      await this.#one(() => this.#record(context, id, { kind: "step_ended", part, index, result }));
    }
    const complete = plan?.steps.every((_, index) =>
      ran.some((r) => r.part === "steps" && r.index === index && r.result === "done"),
    );
    if (!complete || ran.some((r) => r.part === "recovery"))
      return this.#stopFor(context, id, "interrupted");
    if (signal.aborted) return this.#stopFor(context, id, "stopped");
    return this.#verify(context, item, "steps", signal);
  }

  #changes(): PlannedChanges {
    const { changes } = this.#ports;
    if (changes === null) throw refuse("operation_disabled", "there is no change planner");
    if ((changes.synthetic as unknown) !== true)
      throw refuse("operation_disabled", "only simulated changes are allowed");
    return changes;
  }

  /** The cloud plan whose turn it is: the first one, or the one that undoes it. */
  #nextPlan({ plan, recoveryRef }: Item): string | null {
    return recoveryRef ?? plan?.cloudPlan ?? null;
  }

  #untried(context: Context, planRef: string): StoredPlan {
    const stored = this.#changes().load(context, planRef);
    if (stored === null) throw refuse("not_found", "the planner has no such plan");
    if (stored.plan.evidenceClass !== "synthetic")
      throw refuse("operation_disabled", "only simulated changes are allowed");
    if (stored.status !== "validated") throw refuse("conflict", "the cloud plan was tried before");
    if (!(this.#ports.clock.now() < Date.parse(stored.plan.expiresAt)))
      throw refuse("stale_state", "the cloud plan has expired. Plan again");
    return stored;
  }

  /** Takes the steps from the planner, so that nobody can describe a plan as something else. */
  #fromPlanner(context: Context, id: string, given: PlanInput) {
    if (given.steps.length > 0 || given.recovery.length > 0)
      throw refuse("invalid_request", "the steps come from the cloud plan");
    const { ref, plan } = this.#untried(context, given.cloudPlan ?? "");
    if ((this.#cloudPlans.get(ref) ?? id) !== id)
      throw refuse("conflict", "the cloud plan belongs to another incident");
    if (plan.recovers !== null) throw refuse("invalid_request", "the cloud plan undoes another");
    const { requestedBy } = plan;
    if (this.#ports.roleOf({ ...context, principalId: requestedBy }) !== "executor")
      throw refuse("policy_denied", "the executor has to ask for the cloud plan");
    if (plan.risk !== given.risk) throw refuse("policy_denied", "the cloud plan has another risk");
    if (plan.steps.some((s) => ["forward_only", "irreversible"].includes(s.recoverability)))
      throw refuse("policy_denied", "a step of the cloud plan has no way back");
    const bare = ({ operationId, target }: Step): Step => ({ operationId, target });
    const recovery = plan.steps.flatMap((s) => (s.recovery === null ? [] : [bare(s.recovery)]));
    return {
      plan: { ...given, steps: plan.steps.map(bare), recovery },
      cloudPlanBy: requestedBy,
    };
  }

  async #runPlan(
    context: Context,
    item: Item,
    planRef: string,
    approvalRef: string,
    signal: AbortSignal,
  ): Promise<ItemView> {
    const changes = this.#changes();
    let receipt: AttemptReceipt;
    try {
      receipt = await changes.execute(context, { planRef, approvalRef }, signal);
    } catch (error) {
      // Otherwise something may have begun, and `settle` finds out what. After a conflict another
      // executor can hold the plan and be about to start.
      const isBusy = error instanceof ConnectorError && error.code === "conflict";
      if (!isBusy && changes.load(context, planRef)?.status === "validated")
        await this.#one(() => this.#record(context, item.id, { kind: "not_started" }));
      throw error;
    }
    return this.#afterPlan(context, item, receipt, signal);
  }

  #afterPlan(
    context: Context,
    item: Item,
    { status, reason, recovers }: AttemptReceipt,
    signal: AbortSignal,
  ): Promise<ItemView> {
    const { id } = item;
    const isBack = recovers !== null;
    if (status === "succeeded") {
      if (isBack && reason !== null) return this.#stopFor(context, id, "restored_not_healthy");
      return this.#verify(context, item, isBack ? "recovery" : "steps", signal);
    }
    if (status === "unknown") return this.#doubt(context, item, "step_result_unknown");
    // Of the way back, nothing was done. The planner can plan it again.
    if (isBack && status === "failed") return this.#needRecovery(context, id, "recovery_refused");
    if (status === "failed") return this.#stopFor(context, id, "nothing_in_place");
    if (status !== "recovery_required") throw refuse("conflict", "the cloud plan is still running");
    // Also of the way back. The next plan has only what is still missing.
    const part = isBack ? "recovery_incomplete" : "change_incomplete";
    return this.#needRecovery(context, id, signal.aborted ? "stopped" : part);
  }

  /** With a cloud plan the way stays open: the planner can still find out or plan the way back. */
  #doubt(context: Context, { id, plan }: Item, reason: string): Promise<ItemView> {
    if (plan?.cloudPlan == null) return this.#stopFor(context, id, reason);
    return this.#one(() => this.#record(context, id, { kind: "in_doubt", reason }));
  }

  #needRecovery(context: Context, id: string, reason: string): Promise<ItemView> {
    return this.#one(() => this.#record(context, id, { kind: "recovery_needed", reason }));
  }

  /** The planner may call a change riskier than the manifest does, and never less risky. */
  #risksOf(
    plan: PlanInput,
    // The way back of a cloud plan is approved by itself, with its own risk.
    steps: readonly Step[] = plan.cloudPlan === null
      ? [...plan.steps, ...plan.recovery]
      : plan.steps,
  ): void {
    for (const { operationId } of steps) {
      const risk = this.#ports.riskOf(operationId);
      // A word that is not a known risk is no answer either.
      if (risk === null || !RISKS.includes(risk))
        throw refuse("operation_disabled", "a step is not in the manifest");
      if (RISKS.indexOf(risk) > RISKS.indexOf(plan.risk))
        throw refuse("policy_denied", "the plan understates its risk");
    }
  }

  /** Why a step may not run now, although it could when the run began. Null if it may. */
  async #barrier(context: Context, item: Item, step: Step, signal: AbortSignal) {
    const stopped = () => signal.aborted;
    if (stopped()) return "stopped";
    // Whoever withdrew the approval may not want the way back either, so nothing else runs.
    if (!(await this.#inForce(context, item))) return "approval_withdrawn";
    if (stopped()) return "stopped";
    try {
      if (item.plan) this.#risksOf(item.plan, [step]);
      return null;
    } catch {
      return "risk_changed";
    }
  }

  /** Whether the approval that this run used is still in force. */
  async #inForce(context: Context, item: Item): Promise<boolean> {
    if (!item.approval) return false;
    const { approvalRef, expiresAt } = item.approval;
    const use = { approvalRef, binding: this.#binding(item, expiresAt) };
    const still = await this.#ports.approvals.confirm(context, use).catch(() => null);
    return (still?.allowed as unknown) === true;
  }

  async #carryOut(context: Context, item: Item, signal: AbortSignal) {
    const { id } = item;
    const steps = item.plan?.steps ?? [];
    for (const [index, step] of steps.entries()) {
      const barrier = await this.#barrier(context, item, step, signal);
      if (barrier) return this.#stopFor(context, id, barrier);
      const result = await this.#step(context, item, "steps", index, step, signal);
      if (result === "unknown") return this.#stopFor(context, id, "step_result_unknown");
      if (result === "failed") return this.#recover(context, item, index - 1, signal);
    }
    return this.#verify(context, item, "steps", signal);
  }

  async #step(
    context: Context,
    { id, attemptRef }: Item,
    part: "steps" | "recovery",
    index: number,
    step: Step,
    signal: AbortSignal,
  ): Promise<StepResult> {
    await this.#one(() => this.#record(context, id, { kind: "step_started", part, index }));
    let result: StepResult = await this.#ports.executor
      .run(step, attemptRef ?? "", signal)
      .catch(() => "unknown" as const);
    if (result !== "done" && result !== "failed") {
      const seen = await this.#look(step, attemptRef);
      result = seen === "applied" ? "done" : seen === "not_applied" ? "failed" : "unknown";
    }
    await this.#one(() => this.#record(context, id, { kind: "step_ended", part, index, result }));
    return result;
  }

  #look(step: Step, attemptRef: string | null) {
    return this.#ports.executor.look(step, attemptRef ?? "").catch(() => "unknown" as const);
  }

  /** Undoes the steps up to `last`, the latest first. */
  async #recover(context: Context, item: Item, last: number, signal: AbortSignal) {
    const stopped = () => signal.aborted;
    // A stop is a stop. Whether to go back is then for a person to say.
    if (stopped()) return this.#stopFor(context, item.id, "stopped");
    for (let index = last; index >= 0; index--) {
      const step = item.plan?.recovery[index];
      if (!step) return this.#stopFor(context, item.id, "recovery_failed");
      const barrier = await this.#barrier(context, item, step, signal);
      if (barrier) return this.#stopFor(context, item.id, barrier);
      const result = await this.#step(context, item, "recovery", index, step, signal);
      if (result !== "done") return this.#stopFor(context, item.id, "recovery_failed");
      if (index > 0 && stopped()) return this.#stopFor(context, item.id, "stopped");
    }
    return this.#verify(context, item, "recovery", signal);
  }

  async #verify(
    context: Context,
    item: Item,
    after: "steps" | "recovery",
    signal: AbortSignal,
  ): Promise<ItemView> {
    const { id, plan } = item;
    const names = plan?.postchecks ?? [];
    const checks = await this.#checks(names, after, signal);
    // A stopped run is not called a success, even if every step had already gone out.
    if (checks === null) return this.#doubt(context, item, "stopped");
    // A failure counts, whoever asked for the check. Two answers to one name are no answer.
    const failed = checks.some((c) => c.status === "failed");
    const hasPassed = (name: string) => {
      const found = checks.filter((c) => c.name === name);
      return found.length === 1 && found[0]?.status === "passed";
    };
    const passed = names.length > 0 && names.every(hasPassed);
    // Anything between passed and failed is not known, and that is not a pass.
    const verdict = failed ? false : passed ? true : null;
    await this.#one(() => this.#record(context, id, { kind: "checked", after, passed: verdict }));
    if (verdict === null) return this.#doubt(context, item, "check_not_known");
    const planRef = this.#nextPlan(item);
    if (verdict && planRef !== null) {
      // The plan can be long done, and the checks take time. Somebody can have changed it since.
      const isSame = await this.#changes()
        .isUnchanged(context, planRef)
        .catch(() => null);
      if (isSame === null) return this.#doubt(context, item, "state_not_known");
      if (!isSame) return this.#stopFor(context, id, "changed_since");
    }
    if (verdict) return this.#succeed(context, item, after, signal);
    if (after === "recovery") return this.#stopFor(context, id, "recovery_failed");
    if (plan?.cloudPlan != null) return this.#needRecovery(context, id, "check_failed");
    return this.#recover(context, item, (plan?.steps.length ?? 0) - 1, signal);
  }

  /** The end of a run that nobody stopped. From then on there is nothing left to stop. */
  #succeed(context: Context, item: Item, after: "steps" | "recovery", signal: AbortSignal) {
    const { id, plan } = item;
    return this.#one(() => {
      if (signal.aborted) {
        if (plan?.cloudPlan == null) return this.#end(context, id, "needs_person", "stopped");
        return this.#record(context, id, { kind: "in_doubt", reason: "stopped" });
      }
      this.#stops.delete(id);
      return after === "steps"
        ? this.#end(context, id, "resolved", "checks_passed")
        : this.#end(context, id, "recovered", "previous_state_restored");
    });
  }

  /** The checks, none of them if they cannot be made, or null after a stop. */
  async #checks(
    names: readonly string[],
    after: "steps" | "recovery",
    signal: AbortSignal,
  ): Promise<readonly Check[] | null> {
    // The stop can come at any time, also before anybody listens for it.
    const isStopped = () => signal.aborted;
    if (isStopped()) return null;
    const ask = async () => this.#ports.executor.check(names, after);
    let onStop = (): void => undefined;
    const stopped = new Promise<null>((resolve) => {
      onStop = () => {
        resolve(null);
      };
      signal.addEventListener("abort", onStop, { once: true });
    });
    try {
      const answer = ask().catch(() => []);
      const checks = isStopped() ? null : await Promise.race([answer, stopped]);
      return isStopped() ? null : checks;
    } finally {
      signal.removeEventListener("abort", onStop);
    }
  }

  #stopFor(context: Context, id: string, reason: string): Promise<ItemView> {
    return this.#one(() => this.#end(context, id, "needs_person", reason));
  }

  #end(context: Context, id: string, end: End, reason: string): Promise<ItemView> {
    return this.#record(context, id, { kind: "ended", end, reason });
  }

  #binding({ changeDigest, plannedBy, incident, plan }: Item, expiresAt: string): ApprovalBinding {
    if (!changeDigest || !plannedBy || !plan) throw refuse("conflict", "there is no change");
    return {
      planDigest: changeDigest,
      projectKey: this.#ports.projectKey,
      requestedBy: plannedBy,
      environment: incident.resource.environment,
      risk: plan.risk,
      // A step here has no values yet, so what is approved is the bare call.
      steps: plan.steps.map(({ operationId, target }) => ({
        ...{ operationId, target },
        requestDigest: requestDigest({ operationId, target, params: {}, body: {}, files: [] }),
      })),
      policyRevision: this.#ports.policyRevision(),
      grantRevision: this.#ports.grantRevision(),
      expiresAt,
    };
  }

  async #readPatch(context: Context, { leaseRef, plan }: Item): Promise<Patch> {
    const patch = leaseRef ? await this.#ports.branches.read(context, leaseRef) : null;
    if (!patch) throw refuse("conflict", "the branch is no longer held");
    const { repository, files } = patch;
    if (repository !== plan?.repository || files.length === 0)
      throw refuse("plan_mismatch", "the patch is empty or for another repository");
    if (!files.every((file) => plan.files.includes(file)))
      throw refuse("policy_denied", "the patch changes a file the plan does not name");
    return patch;
  }

  #digest({ planDigest }: Item, patch: Patch): Sha256 {
    if (!planDigest) throw refuse("conflict", "there is no plan");
    return changeDigestOf(planDigest, patch);
  }

  async #unchanged(context: Context, item: Item): Promise<void> {
    const patch = await this.#readPatch(context, item);
    if (this.#digest(item, patch) !== item.changeDigest)
      throw refuse("plan_mismatch", "the branch changed after it was submitted");
  }

  #fresh(evidence: IncidentInput["evidence"]): void {
    const now = this.#ports.clock.now();
    const dates = new Map(this.#receipts);
    for (const { digest, observedAt, expiresAt } of evidence) {
      // A digest names one exact receipt, and a receipt does not get other dates later.
      const known = dates.get(digest) ?? { observedAt, expiresAt };
      if (known.observedAt !== observedAt || known.expiresAt !== expiresAt)
        throw refuse("stale_state", "a receipt came back with other dates");
      dates.set(digest, known);
      if (!(Date.parse(observedAt) <= now && now < Date.parse(expiresAt)))
        throw refuse("stale_state", "a receipt has expired or is from the future");
    }
  }

  /** The evidence is valid and still has what the diagnosis was built on. */
  #current({ incident, diagnosis }: Item): void {
    this.#fresh(incident.evidence);
    const known = new Set(incident.evidence.map((e) => e.digest));
    const leading = diagnosis?.hypotheses.find((h) => h.id === diagnosis.leading);
    if (!leading?.supports.every((one) => known.has(one)))
      throw refuse("stale_state", "the evidence behind the diagnosis is gone. Diagnose again");
  }

  /** What still holds of the old receipts, and the new ones. Of too many, the latest stay. */
  #join(old: readonly Evidence[], added: readonly Evidence[]): Evidence[] {
    const now = this.#ports.clock.now();
    const all = new Map(old.filter((e) => now < Date.parse(e.expiresAt)).map((e) => [e.digest, e]));
    for (const one of added) all.set(one.digest, one);
    return [...all.values()]
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))
      .slice(0, MAX_EVIDENCE);
  }

  #own(context: Context): void {
    requireContext(context);
    if (context.projectKey !== this.#ports.projectKey)
      throw refuse("policy_denied", "the context belongs to another project");
  }

  async #may(context: Context, action: Action, id: string | null): Promise<void> {
    this.#own(context);
    if (!(this.#ports.clock.now() < Date.parse(context.deadline)))
      throw refuse("deadline_exceeded", "the deadline has passed");
    if (this.#ports.roleOf(context) !== ACTIONS[action])
      throw refuse("policy_denied", "the principal does not have the role");
    const item = id === null ? null : this.#item(id);
    if (item && item.incident.resource.environment !== context.environment)
      throw refuse("policy_denied", "the incident is in another environment");
    const allowed: unknown = await this.#ports.allows(context, action, id).catch(() => false);
    if (allowed !== true) throw refuse("policy_denied", "policy refused the action");
  }

  #item(id: string): Item {
    const item = this.#items.get(id);
    if (!item) throw refuse("not_found", "no such incident");
    return item;
  }

  #at(id: string, ...states: State[]): Item {
    const item = this.#item(id);
    if (!states.includes(item.state)) throw refuse("conflict", "not possible in this state");
    return item;
  }

  /** One transition at a time, so that no check is overtaken by another caller. */
  #one<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #record(context: Context, incidentId: string, happened: Happened): Promise<ItemView> {
    const event: WorkflowEvent = sealEvent<WorkflowEvent>(WORKFLOW_LOG, {
      sequence: this.#sequence,
      projectKey: this.#ports.projectKey,
      incidentId,
      at: new Date(this.#ports.clock.now()).toISOString(),
      principalId: context.principalId,
      happened,
      previous: this.#last,
      evidenceClass: "synthetic",
    });
    try {
      await this.#ports.log.append(structuredClone(event));
    } catch {
      throw refuse("audit_unavailable", "the step could not be stored");
    }
    this.#apply(event);
    return this.#view(this.#item(incidentId));
  }

  #apply({ happened: h, incidentId: id, principalId, sequence, digest }: WorkflowEvent): void {
    this.#sequence = sequence + 1;
    this.#last = digest;
    if (h.kind === "opened" || h.kind === "seen_again")
      for (const { digest: one, observedAt, expiresAt } of h.kind === "opened"
        ? h.incident.evidence
        : h.evidence)
        this.#receipts.set(one, { observedAt, expiresAt });
    if (h.kind === "opened") {
      this.#items.set(id, {
        ...{ id, incident: h.incident, follows: h.follows, state: "open", reason: null },
        ...{ sightings: 1, existingIssue: h.incident.existingIssue, issueRequested: false },
        ...{ makers: new Set([principalId]), diagnosis: null, plan: null, planDigest: null },
        ...{ plannedBy: null, leaseRef: null, oldLeaseRef: null, patch: null },
        changeDigest: null,
        ...{ reviewedBy: null, attemptRef: null, recoveryRef: null, approval: null, ran: [] },
      });
      return;
    }
    const item = this.#item(id);
    switch (h.kind) {
      case "seen_again":
        item.sightings += 1;
        item.incident = { ...item.incident, evidence: h.evidence };
        item.existingIssue ??= h.existingIssue;
        break;
      case "issue_requested":
        item.issueRequested = true;
        break;
      case "issue_opened":
        item.existingIssue = h.issue;
        break;
      case "diagnosed":
        item.oldLeaseRef = item.leaseRef ?? item.oldLeaseRef;
        Object.assign(item, {
          ...{ state: "diagnosed", diagnosis: h.diagnosis, plan: null, planDigest: null },
          ...{ plannedBy: null, leaseRef: null, patch: null, changeDigest: null, reviewedBy: null },
        });
        item.makers.add(principalId);
        break;
      case "planned":
        item.oldLeaseRef = item.leaseRef ?? item.oldLeaseRef;
        Object.assign(item, {
          ...{ state: "planned", plan: h.plan, planDigest: h.planDigest, plannedBy: principalId },
          ...{ leaseRef: null, patch: null, changeDigest: null, reviewedBy: null },
        });
        item.makers.add(principalId);
        if (h.cloudPlanBy !== null) item.makers.add(h.cloudPlanBy);
        if (h.plan.cloudPlan !== null) this.#cloudPlans.set(h.plan.cloudPlan, id);
        break;
      case "branch_taken":
        Object.assign(item, { state: "branch_ready", leaseRef: h.leaseRef, oldLeaseRef: null });
        item.makers.add(principalId);
        break;
      case "submitted":
        Object.assign(item, { state: "in_review", patch: h.patch, changeDigest: h.changeDigest });
        item.makers.add(principalId);
        break;
      case "reviewed":
        // After a rejection the branch stays, so that the patch can be improved.
        item.state = h.review.verdict === "approve" ? "reviewed" : "branch_ready";
        item.reviewedBy = principalId;
        break;
      case "execution_started":
        Object.assign(item, {
          ...{ state: "executing", attemptRef: h.attemptRef },
          approval: { approvalRef: h.approvalRef, expiresAt: h.expiresAt },
        });
        break;
      case "step_started":
        item.ran.push({ part: h.part, index: h.index, result: null });
        break;
      case "step_ended": {
        const step = item.ran.findLast((r) => r.part === h.part && r.index === h.index);
        if (step) step.result = h.result;
        break;
      }
      case "checked":
        break;
      case "not_started":
        item.state = item.recoveryRef === null ? "reviewed" : "recovery_planned";
        Object.assign(item, { attemptRef: null, approval: null });
        break;
      case "plan_closed":
        Object.assign(item, { attemptRef: null, approval: null });
        if (item.recoveryRef !== null) {
          Object.assign(item, { state: "recovery_needed", recoveryRef: null });
          break;
        }
        item.oldLeaseRef = item.leaseRef ?? item.oldLeaseRef;
        Object.assign(item, {
          ...{ state: "diagnosed", plan: null, planDigest: null, plannedBy: null },
          ...{ leaseRef: null, patch: null, changeDigest: null, reviewedBy: null },
        });
        break;
      case "in_doubt":
        Object.assign(item, { state: "in_doubt", reason: h.reason });
        break;
      case "recovery_needed":
        Object.assign(item, { state: "recovery_needed", reason: h.reason, recoveryRef: null });
        break;
      case "recovery_planned":
        Object.assign(item, { state: "recovery_planned", recoveryRef: h.recoveryRef });
        break;
      case "ended":
        Object.assign(item, { state: h.end, reason: h.reason });
        break;
    }
  }

  #view(item: Item): ItemView {
    const { id, state, reason, sightings, existingIssue, follows } = item;
    const { planDigest, changeDigest, attemptRef, recoveryRef } = item;
    return {
      ...{ evidenceClass: "synthetic", id, state, reason, sightings, existingIssue, follows },
      ...{ planDigest, changeDigest, attemptRef, recoveryRef },
    };
  }
}
