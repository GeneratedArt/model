import { canonicalize, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type Clock,
  type Context,
  createContext,
  type ErrorCode,
  type HttpPort,
  type OperationCall,
  type OperationClient,
  type Outcome,
} from "../../core/contracts/index.ts";
import { pick } from "../bench/index.ts";
import type { Json } from "../mock/index.ts";
import { Guard } from "./guard.ts";
import { type CertificationPlan, planCertification, planProblems, type StopRule } from "./plan.ts";
import {
  type Evidence,
  evidenceDigest,
  type Sample,
  type Scope,
  TRIAL_STEPS,
  type TrialStep,
} from "./scope.ts";

/** An owner's decision. The host looks it up. Nothing that a caller passes in can be one. */
export interface Decision {
  readonly by: string;
  readonly planDigest: Sha256;
  readonly expiresAt: string;
}

/** What the provider and the grant say about the token, without the token. */
export interface TokenFacts {
  readonly status: "active" | "disabled" | "expired" | "unknown";
  /** The alias of the account the token belongs to, as the provider reports it. */
  readonly accountAlias: string | null;
  readonly grantRevision: string;
  readonly permissions: readonly string[];
}

export interface Connection {
  readonly client: OperationClient;
  verifyToken(context: Context): Promise<TokenFacts>;
  /** One step of a trial in the disposable environment. It never repeats a step by itself. */
  readonly trial?: (
    step: TrialStep,
    trial: number,
    signal: AbortSignal,
  ) => Promise<"done" | "failed" | "unknown">;
}

/** What only a host can give. This repository has none that leads to a real account. */
export interface RealPorts {
  loadScope(scopeRef: string): Promise<unknown>;
  decision(planDigest: Sha256, purpose: string): Promise<Decision | null>;
  /** The provider's IDs of the scope's accounts and zones. Nothing else is reachable. */
  scopeIds(scope: Scope): Promise<readonly string[]>;
  /** Builds the connector on the guarded network. */
  connect(scope: Scope, guard: (http: HttpPort) => HttpPort): Promise<Connection>;
  evidence(digest: Sha256): Promise<Evidence | null>;
  /** The price of all requests so far in millionths, or null when nobody knows. */
  costSoFar(sent: number): Promise<number | null>;
  /** The commit and the manifest that run now. */
  current(): { readonly revision: string; readonly manifestDigest: Sha256 };
  /** Keeps the report in private storage. */
  store(outputRef: string, report: CertificationReport): Promise<void>;
  readonly clock: Clock;
}

export type Verdict =
  /** The same as the independent source. */
  | "match"
  | "mismatch"
  /** The independent source has no answer. */
  | "nothing_to_compare"
  | "denied"
  | "not_entitled"
  | "failed"
  | "skipped";

export interface SampleResult {
  readonly id: string;
  readonly operationId: string;
  readonly verdict: Verdict;
  readonly code: ErrorCode | null;
  /** A short answer can be guessed from its digest, so the report stays private all the same. */
  readonly got: Sha256 | null;
  readonly expected: Sha256 | null;
  readonly requests: number;
  readonly observedAt: string | null;
}

export type StepState = "done" | "failed" | "unknown" | "skipped";
export interface TrialResult {
  readonly trial: number;
  readonly steps: Readonly<Record<TrialStep, StepState>>;
}

export type EvidenceClass = "mock" | "real_read" | "dev_write";

export interface CertificationReport {
  readonly schemaVersion: 1;
  readonly mode: Scope["mode"];
  /** Follows from the network that was really used. The mode does not decide it. */
  readonly evidenceClass: EvidenceClass;
  readonly planDigest: Sha256;
  readonly revision: string;
  readonly manifestDigest: Sha256;
  /**
   * `complete` says that everything ran and agreed. `incomplete` that something is missing.
   * None of them is a certificate: that needs a reviewer and the gate of the phase.
   */
  readonly state: "complete" | "incomplete" | "failed";
  readonly stoppedBy: StopRule | null;
  readonly approvedBy: string;
  readonly independentSource: { readonly by: string; readonly digest: Sha256 } | null;
  readonly operations: readonly {
    readonly id: string;
    readonly descriptorDigest: Sha256;
    /** What this run showed. Reading once does not show which permission was needed. */
    readonly access: "worked" | "denied" | "not_entitled" | "unknown";
  }[];
  readonly samples: readonly SampleResult[];
  readonly trials: readonly TrialResult[];
  /** Trials whose resources may still be there. Somebody has to look and remove them. */
  readonly leftBehind: readonly number[];
  readonly requests: { readonly sent: number; readonly cap: number };
  readonly cost: {
    readonly micros: number | null;
    readonly cap: number;
    readonly currency: string;
  };
  readonly startedAt: string;
  readonly endedAt: string;
  readonly digest: Sha256;
}

/** Why a run did not start. Nothing was sent. */
export interface Refusal {
  readonly refused: string;
  readonly plan: CertificationPlan | null;
}
export type Certification = { readonly report: CertificationReport } | Refusal;

class Stop extends Error {
  readonly rule: StopRule;
  constructor(rule: StopRule) {
    super(rule);
    this.rule = rule;
  }
}

const sealed = (value: Json): Sha256 => structuredDigest("cloudflare/certified-answer/v1", value);
const inOrder = (value: Json): Json =>
  Array.isArray(value)
    ? value.toSorted((a, b) => (canonicalize(a) < canonicalize(b) ? -1 : 1))
    : value;

/**
 * Runs a certification in the scope that an owner approved. Before the first request it checks
 * the plan, the decision, the window and the evidence. Afterwards every request passes the guard.
 */
export async function runReal(
  request: { readonly mode: Scope["mode"]; readonly scopeRef: string; readonly preparedBy: string },
  ports: RealPorts,
  signal: AbortSignal = new AbortController().signal,
): Promise<Certification> {
  const { clock } = ports;
  const no = (refused: string, plan: CertificationPlan | null = null): Refusal => ({
    refused,
    plan,
  });
  const input = await ports.loadScope(request.scopeRef).catch(() => null);
  if (input === null) return no("no_scope");
  const { revision, manifestDigest } = ports.current();
  let plan: CertificationPlan;
  try {
    plan = planCertification(input, { revision, preparedBy: request.preparedBy });
  } catch {
    return no("invalid_scope");
  }
  const { scope } = plan;
  if (scope.scopeRef !== request.scopeRef || scope.mode !== request.mode)
    return no("another_scope");
  if (manifestDigest !== plan.manifestDigest) return no("revision_changed", plan);
  const [problem] = planProblems(plan);
  if (problem !== undefined) return no(problem, plan);

  const decide = async (purpose: string): Promise<Decision | null> => {
    const found = await ports.decision(plan.digest, purpose).catch(() => null);
    const isGood =
      found !== null &&
      found.by !== "" &&
      found.by !== plan.preparedBy &&
      found.planDigest === plan.digest &&
      clock.now() < Date.parse(found.expiresAt);
    return isGood ? found : null;
  };
  const decisions = new Map<string, Decision>();
  for (const purpose of plan.approvalsNeeded) {
    const decision = await decide(purpose);
    if (decision === null) return no(`not_approved:${purpose}`, plan);
    decisions.set(purpose, decision);
  }
  const [from, until] = [Date.parse(scope.window.from), Date.parse(scope.window.until)];
  const isOutside = (): boolean => clock.now() < from || clock.now() >= until;
  if (isOutside()) return no("outside_window", plan);
  if (signal.aborted) return no("cancelled", plan);

  let evidence: Evidence | null = null;
  if (scope.evidenceDigest !== null) {
    evidence = await ports.evidence(scope.evidenceDigest).catch(() => null);
    if (evidence === null) return no("no_evidence", plan);
    // It was fixed before the first read, so nobody can fit it to what the connector said.
    if (evidenceDigest(evidence) !== scope.evidenceDigest) return no("evidence_changed", plan);
    if (evidence.by === "" || evidence.by === plan.preparedBy)
      return no("evidence_not_independent", plan);
  }

  const scopeIds = await ports.scopeIds(scope).catch(() => null);
  if (scopeIds?.length !== scope.accounts.length + scope.zones.length)
    return no("scope_not_resolved", plan);

  // --- From here on something may be sent ---

  const startedAt = new Date(clock.now()).toISOString();
  let stoppedBy: StopRule | null = null;
  // A function, because it changes while this one waits.
  const stopped = (): StopRule | null => stoppedBy;
  const halt = new AbortController();
  const stop = (rule: StopRule): void => {
    stoppedBy ??= rule;
    halt.abort();
  };
  const cancel = (): void => {
    stop("cancelled");
  };
  signal.addEventListener("abort", cancel, { once: true });
  const guard = new Guard(
    scope,
    scopeIds,
    () => {
      if (stopped() !== null) return stopped();
      if (isOutside()) return "outside_window";
      return null;
    },
    stop,
  );
  let cost: number | null = 0;
  /** Asked before every step, because any of it can change while a run is going on. */
  const goOn = async (purpose: string): Promise<void> => {
    const rule = stopped();
    if (rule !== null) throw new Stop(rule);
    if (isOutside()) throw new Stop("outside_window");
    if ((await decide(purpose)) === null) throw new Stop("approval_withdrawn");
    const now = ports.current();
    if (now.revision !== plan.revision || now.manifestDigest !== plan.manifestDigest)
      throw new Stop("revision_changed");
    if (guard.sent >= scope.requestCap) throw new Stop("request_cap");
    cost = await ports.costSoFar(guard.sent).catch(() => null);
    if (cost === null) throw new Stop("cost_unknown");
    if (cost > scope.costCap.micros) throw new Stop("cost_cap");
  };
  const context = createContext({
    projectKey: scope.projectKey,
    principalId: "agent:certification",
    environment: scope.environment,
    requestId: `cert_${plan.digest.slice(7, 31)}`,
    deadline: scope.window.until,
  });

  const samples: SampleResult[] = [];
  const trials: TrialResult[] = [];
  const purpose = scope.mode === "real_read" ? "real_read" : "create";
  try {
    const connection = await ports.connect(scope, guard.wrap);
    const checkToken = async (): Promise<void> => {
      const before = guard.sent;
      const facts = await connection.verifyToken(context).catch(() => null);
      const rule = stopped();
      if (rule !== null) throw new Stop(rule);
      // A remembered answer says nothing about now.
      const problem = guard.sent === before ? "token_not_active" : tokenProblem(facts, scope);
      if (problem !== null) throw new Stop(problem);
    };
    await goOn(purpose);
    await checkToken();
    for (const sample of scope.samples) {
      await goOn(purpose);
      samples.push(
        await readSample(connection.client, context, sample, scope, guard, evidence, halt),
      );
      if (samples.at(-1)?.verdict === "denied") await checkToken();
    }
    if (scope.trials !== null) {
      for (let trial = 1; trial <= scope.trials.count; trial++) {
        const result: Record<TrialStep, StepState> = {
          ...{ create: "skipped", deploy: "skipped", rollback: "skipped", cleanup: "skipped" },
        };
        trials.push({ trial, steps: result });
        await runTrial(connection, trial, result, goOn, guard, halt.signal);
      }
    }
    // The permissions could have changed under the last reads.
    await goOn(purpose);
    await checkToken();
  } catch (error) {
    stop(error instanceof Stop ? error.rule : "step_uncertain");
  } finally {
    signal.removeEventListener("abort", cancel);
  }

  cost = await ports.costSoFar(guard.sent).catch(() => null);
  if (cost === null) stop("cost_unknown");
  else if (cost > scope.costCap.micros) stop("cost_cap");
  const done = new Set(samples.map(({ id }) => id));
  for (const { id, operationId } of scope.samples) {
    if (done.has(id)) continue;
    samples.push({
      ...{ id, operationId, verdict: "skipped", code: null, got: null, expected: null },
      ...{ requests: 0, observedAt: null },
    });
  }
  const isWrong =
    samples.some(({ verdict }) => verdict === "mismatch") ||
    trials.some(({ steps }) => Object.values(steps).includes("failed"));
  const isWhole =
    stopped() === null &&
    samples.every(({ verdict }) => verdict === "match") &&
    trials.length === (scope.trials?.count ?? 0);
  // Without a single request there is no evidence of any class.
  const isReal = guard.synthetic === false && guard.sent > 0;
  const seal = (rule: StopRule | null): CertificationReport => {
    const base = {
      schemaVersion: 1,
      mode: scope.mode,
      evidenceClass: isReal ? scope.mode : "mock",
      planDigest: plan.digest,
      revision: plan.revision,
      manifestDigest: plan.manifestDigest,
      state: isWrong ? "failed" : isWhole && rule === null ? "complete" : "incomplete",
      stoppedBy: rule,
      approvedBy: decisions.get(purpose)?.by ?? "",
      independentSource:
        evidence === null || scope.evidenceDigest === null
          ? null
          : { by: evidence.by, digest: scope.evidenceDigest },
      operations: scope.operations.map(({ id, descriptorDigest: digest }) => ({
        ...{ id, descriptorDigest: digest },
        access: accessOf(samples.filter(({ operationId }) => operationId === id)),
      })),
      ...{ samples, trials },
      leftBehind: trials
        .filter(
          ({ steps }) => ["done", "unknown"].includes(steps.create) && steps.cleanup !== "done",
        )
        .map(({ trial }) => trial),
      requests: { sent: guard.sent, cap: scope.requestCap },
      cost: { micros: cost, cap: scope.costCap.micros, currency: scope.costCap.currency },
      ...{ startedAt, endedAt: new Date(clock.now()).toISOString() },
    } as const;
    return { ...base, digest: structuredDigest("cloudflare/certification/v1", base) };
  };
  const report = seal(stopped());
  try {
    await ports.store(scope.outputRef, report);
    return { report };
  } catch {
    // Evidence that nobody kept cannot be reviewed.
    return { report: seal(stopped() ?? "output_failed") };
  }
}

function tokenProblem(facts: TokenFacts | null, { accounts, grant }: Scope): StopRule | null {
  if (facts?.status !== "active") return "token_not_active";
  if (facts.accountAlias === null || !accounts.includes(facts.accountAlias)) return "wrong_account";
  if (facts.grantRevision !== grant.revision) return "grant_changed";
  if (grant.permissions.some((one) => !facts.permissions.includes(one)))
    return "permission_missing";
  // A token that can do more than was approved is a risk, even if nobody uses it.
  if (facts.permissions.some((one) => !grant.permissions.includes(one)))
    return "permission_too_wide";
  return null;
}

const MAX_PAGES = 100;

async function readSample(
  client: OperationClient,
  context: Context,
  sample: Sample,
  scope: Scope,
  guard: Guard,
  evidence: Evidence | null,
  halt: AbortController,
): Promise<SampleResult> {
  const { id, operationId, target, limit } = sample;
  const before = guard.sent;
  const outcomes: Outcome<unknown>[] = [];
  let cursor: string | null = null;
  do {
    const call: OperationCall = {
      operationId,
      target: {
        ...{ kind: target.kind, alias: target.alias, scopeAlias: target.scope },
        environment: scope.environment,
      },
      ...(limit === null ? {} : { limit }),
      ...(cursor === null ? {} : { cursor }),
    };
    const outcome: Outcome<unknown> = await client.read(context, call, halt.signal);
    outcomes.push(outcome);
    if (outcome.status !== "ok") break;
    cursor = outcome.nextCursor;
  } while (cursor !== null && outcomes.length < MAX_PAGES);

  const last = outcomes.at(-1);
  const requests = guard.sent - before;
  const wanted =
    evidence !== null && Object.hasOwn(evidence.answers, id) ? evidence.answers[id] : undefined;
  const expected = wanted === undefined ? null : sealed(inOrder(wanted));
  const base = { id, operationId, requests, observedAt: last?.provenance.observedAt ?? null };
  const code = last?.error?.code ?? null;
  const without = { ...base, code, got: null, expected };
  if (last?.status !== "ok" || cursor !== null) return { ...without, verdict: verdictOf(code) };
  // An answer for which nothing was sent came from somewhere else.
  if (requests === 0) return { ...without, verdict: "failed" };
  const parts = outcomes.map(({ data }) => pick(data, sample.pick));
  if (!parts.every((part) => part !== undefined)) return { ...without, verdict: "failed" };
  const [first = null] = parts;
  const got: Json = parts.length === 1 ? first : parts.flat();
  const mine = sealed(inOrder(got));
  const verdict =
    expected === null ? "nothing_to_compare" : mine === expected ? "match" : "mismatch";
  return { ...base, code: null, got: mine, expected, verdict };
}

const verdictOf = (code: ErrorCode | null): Verdict =>
  code === "not_entitled"
    ? "not_entitled"
    : code === "forbidden" || code === "policy_denied" || code === "unauthorized"
      ? "denied"
      : "failed";

function accessOf(
  samples: readonly SampleResult[],
): CertificationReport["operations"][number]["access"] {
  const verdicts = samples.map(({ verdict }) => verdict);
  if (verdicts.includes("denied")) return "denied";
  if (verdicts.includes("not_entitled")) return "not_entitled";
  const worked = ["match", "mismatch", "nothing_to_compare"];
  return verdicts.length > 0 && verdicts.every((one) => worked.includes(one))
    ? "worked"
    : "unknown";
}

/**
 * Create, deploy, roll back, clean up. After an uncertain step nothing else is sent, not even the
 * cleanup, because what is there is then for a person to find out.
 */
async function runTrial(
  connection: Connection,
  trial: number,
  result: Record<TrialStep, StepState>,
  goOn: (purpose: string) => Promise<void>,
  guard: Guard,
  signal: AbortSignal,
): Promise<void> {
  for (const step of TRIAL_STEPS) {
    if (step !== "cleanup" && Object.values(result).includes("failed")) continue;
    if (step === "cleanup" && result.create !== "done") continue;
    await goOn(step);
    const before = guard.sent;
    const run = connection.trial?.(step, trial, signal) ?? Promise.resolve("unknown" as const);
    const said = await run.catch(() => "unknown" as const);
    result[step] = guard.sent === before ? "unknown" : said;
    if (result[step] === "unknown") throw new Stop("step_uncertain");
    if (step === "cleanup" && result.cleanup === "failed") throw new Stop("cleanup_failed");
  }
}
