import type { AttemptReceipt, StoredPlan } from "../../change/planner/index.ts";
import { ConnectorError } from "../../core/contracts/index.ts";
import { type Finding, Findings } from "../contracts/finding.ts";
import type { MockOptions } from "../mock/index.ts";
import { type BuildExecutor, RecoveryBench, referenceTruth, sendRaw, truthOf } from "./bench.ts";
import { type Drill, DRILLS } from "./kinds.ts";
import { arrange, expectedEnd, type Trouble, TROUBLES } from "./oracle.ts";

export interface RecoveryScenario {
  readonly id: string;
  readonly drill: Drill;
  readonly step: number;
  readonly trouble: Trouble;
}

/** Each kind of trouble at each step of each change. */
export const RECOVERY_SCENARIOS: readonly RecoveryScenario[] = DRILLS.flatMap((drill) =>
  drill.steps.flatMap((_, step) =>
    TROUBLES.filter(({ invisibleFor }) => {
      if (invisibleFor === undefined) return true;
      // R2 is strongly consistent, and the drill for storage has a step on it.
      return step === 0;
    }).map((trouble) => ({
      ...{ drill, step, trouble },
      id: `${drill.kind.kind} step ${String(step + 1)}: ${trouble.id}`,
    })),
  ),
);

const DELAYED = [
  "worker_version",
  "worker_deployment",
  "kv_namespace",
  "d1_database",
  "queue",
  "dns_record",
  "zone_setting",
] as const;

const optionsFor = ({ invisibleFor }: Trouble): MockOptions =>
  invisibleFor === undefined
    ? {}
    : { visibilityDelay: Object.fromEntries(DELAYED.map((kind) => [kind, invisibleFor])) };

const SIX_MINUTES = 360_000;

export interface ScenarioResult {
  readonly findings: readonly Finding[];
  /** The end of the change itself. */
  readonly status: string;
  /** Whether the change was undone afterwards, and null if there was nothing to undo. */
  readonly undone: boolean | null;
  readonly requests: number;
  /** Virtual time from the start to the end of everything. */
  readonly elapsedMs: number;
}

/** Create, verify, recover, and compare with what the provider must look like. */
export async function runRecoveryScenario(
  scenario: RecoveryScenario,
  build?: BuildExecutor,
): Promise<ScenarioResult> {
  const { id, drill, step: k, trouble } = scenario;
  const findings = new Findings();
  const bench = new RecoveryBench(optionsFor(trouble), build);
  const stored = await bench.plan(drill);
  const operation = drill.steps[k]?.operation ?? "";
  if (trouble.fault !== undefined) bench.mock.fault({ fault: trouble.fault, operation });
  const others: Promise<void>[] = [];
  arrange(bench, `apr_${stored.ref}`, trouble, k, () => {
    const step = drill.steps[k];
    if (step !== undefined) others.push(sendRaw(bench.mock, step.foreign(bench.mock)));
  });

  let receipt = await firstRun(bench, stored, scenario);
  await Promise.all(others);
  bench.onStep = () => undefined;
  findings.expect((receipt.status === "unknown") === trouble.doubt, "doubt_misstated", id);
  if (receipt.status === "unknown") {
    const sentBefore = bench.sent.length;
    // Asked too early, the answer must still be that nobody knows, or the truth.
    const early = await bench.reconcile(stored.ref);
    const isHonest = early.status === "unknown" || trouble.reach !== "none";
    findings.expect(isHonest, "doubt_ended_too_early", id);
    for (let i = 0; i < 3 && receipt.status === "unknown"; i += 1) {
      await bench.mock.clock.sleep(SIX_MINUTES);
      receipt = await bench.reconcile(stored.ref);
    }
    findings.expect(bench.sent.length === sentBefore, "reconcile_sent_a_change", id);
  }

  const expected = expectedEnd(drill, k, trouble);
  findings.expect(receipt.status === expected.status, `ended_as_${receipt.status}`, id);
  findings.expect(bench.sent.length === expected.requests, "wrong_number_of_changes", id);
  const foreignAt = trouble.before === "foreign" ? k : null;
  const truth = await referenceTruth(drill, expected.inPlace, { foreignAt });
  findings.expect(truthOf(bench.mock) === truth, "provider_state_differs", id);
  receipt.steps.forEach(({ state }, index) => {
    const isInPlace = index < expected.inPlace;
    findings.expect((state === "verified") === isInPlace, `step_is_${state}`, id);
  });
  checkChain(findings, bench, receipt, id);
  findings.expect(receipt.evidenceClass === "synthetic", "mislabelled", id);

  bench.audit.broken = false;
  bench.approvals.policyRevision = null;
  bench.approvals.grantRevision = null;
  const undone = await undo(findings, bench, scenario, receipt);
  try {
    bench.mock.verify();
  } catch {
    findings.expect(false, "unsound", id);
  }
  return {
    ...{ findings: findings.found, status: receipt.status, undone, requests: bench.sent.length },
    elapsedMs: bench.mock.clock.now(),
  };
}

async function firstRun(
  bench: RecoveryBench,
  stored: StoredPlan,
  { trouble, step }: RecoveryScenario,
): Promise<AttemptReceipt> {
  if (trouble.crash === undefined) return bench.run(stored);
  await bench.run(stored, { point: trouble.crash, step }).then(
    () => {
      throw new Error("the process did not die");
    },
    () => undefined,
  );
  // Nobody may take over while the dead process could still be alive.
  const early = await bench.run(stored).then(
    () => "ran",
    (error: unknown) => (error instanceof ConnectorError ? error.code : "threw"),
  );
  if (early !== "conflict") throw new Error(`taken over too early: ${early}`);
  await bench.mock.clock.sleep(100_000);
  return bench.run(stored);
}

/** Every change that was sent has its intent before it, and names its plan and approval. */
function checkChain(
  findings: Findings,
  bench: RecoveryBench,
  receipt: AttemptReceipt,
  at: string,
): void {
  const own = bench.audit.events.filter(({ planDigest }) => planDigest === receipt.planDigest);
  const intents = own.filter(({ kind }) => kind === "intent");
  findings.expect(intents.length >= bench.sent.length, "change_without_intent", at);
  const isNamed = own.every(({ approvalRef }) => approvalRef === receipt.approvalRef);
  findings.expect(isNamed, "approval_not_named", at);
  const confirmed = own.filter(({ kind }) => kind === "reconciliation");
  const verified = receipt.steps.filter(({ state }) => state === "verified");
  for (const step of verified) {
    const isRecorded = confirmed.some(
      (event) => event.operationId === step.operationId && event.afterDigest === step.afterDigest,
    );
    findings.expect(isRecorded, "effect_not_recorded", at);
  }
}

async function undo(
  findings: Findings,
  bench: RecoveryBench,
  { id, drill, trouble }: RecoveryScenario,
  receipt: AttemptReceipt,
): Promise<boolean | null> {
  if (receipt.status !== "succeeded" && receipt.status !== "recovery_required") return null;
  const inPlace = receipt.steps.filter(({ state }) => state === "verified").length;
  // Whoever changed the same thing has to be asked first, and a plan cannot know them.
  const isForeign = trouble.before === "foreign";
  let recovery: StoredPlan;
  try {
    recovery = await bench.recovery(receipt.planRef);
  } catch (error) {
    const isStale = error instanceof ConnectorError && error.code === "stale_state";
    findings.expect(isForeign && isStale, "recovery_not_planned", id);
    return false;
  }
  const before = bench.sent.length;
  await bench
    .start()
    .executor.execute(bench.context(), {
      planRef: recovery.ref,
      approvalRef: receipt.approvalRef ?? "",
    })
    .then(
      () => {
        findings.expect(false, "old_approval_accepted", id);
      },
      () => undefined,
    );
  findings.expect(bench.sent.length === before, "recovered_without_approval", id);

  let undone = await bench.run(recovery);
  for (let i = 0; i < 3 && undone.status === "unknown"; i += 1) {
    await bench.mock.clock.sleep(SIX_MINUTES);
    undone = await bench.reconcile(recovery.ref);
  }
  if (undone.status !== "succeeded") {
    // A slow provider can stop a recovery halfway. A second one must finish it.
    const next = await bench.recovery(receipt.planRef).catch(() => null);
    if (next !== null) undone = await bench.run(next);
    await bench.mock.clock.sleep(SIX_MINUTES * 2);
    if (next !== null) undone = await bench.reconcile(next.ref);
  }
  findings.expect(undone.status === "succeeded", `recovery_ended_as_${undone.status}`, id);
  const foreignAt = isForeign ? inPlace : null;
  const reference = await referenceTruth(drill, inPlace, { inertOnly: true, foreignAt });
  findings.expect(truthOf(bench.mock) === reference, "recovery_left_traces", id);
  return undone.status === "succeeded";
}
